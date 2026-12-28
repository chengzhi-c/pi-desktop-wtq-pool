const assert = require('node:assert/strict')
const { test } = require('node:test')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
const { loadHost } = require('./host-fixture.cjs')
const doubao = require('../src/doubao-work.ts')

const loopback = fetch
const session = userId => ({ userId, name: userId, cookie: '', query: { userId, device_id: 'device-' + userId, aid: '497858' } })
const model = {
  model_item_key: 'work', name: 'Work', default_mode: 1,
  reasoning_effort_config: { default_level: 5, option_list: [{ level: 3, name: '低' }, { level: 5, name: '高' }] },
  context_length_config: { default_key: '256k', option_list: [{ key: '256k' }, { key: '1m' }] },
}
const catalog = items => new Response(JSON.stringify({ data: { entry_list: [{ active_switch_conf: { menu_conf: { item_list: items } } }] } }))
const identity = userId => new Response(JSON.stringify({ code: '200', data: { user_id: userId, name: userId } }))
const completion = (frames, type = 'text/event-stream') => new Response(frames + 'data: [DONE]\n\n', { headers: { 'content-type': type } })

function sse(event, data) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
}

function conversationCompletion(id, index, text) {
  return completion(
    sse('SSE_ACK', { ack_client_meta: { conversation_id: id, section_id: `section-${index}`, index_in_conv: index, local_conversation_id: 'local-test' } })
    + sse('CHUNK_DELTA', { text })
    + sse('SSE_REPLY_END', { end_type: 3 }),
  )
}

async function gatewayFor(t, upstream, options = {}) {
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { pathname, searchParams } = new URL(url)
    const userId = searchParams.get('userId')
    const reply = upstream(pathname, userId, init)
    if (reply) return reply
    if (pathname.includes('/account/info/')) return identity(userId)
    if (pathname.endsWith('/brief_list')) return catalog([model])
    if (pathname === '/chat') return Response.json({ menuConfV2: { mode_list: { item_list: [] } } })
    if (pathname === '/chat/completion') return completion('event: CHUNK_DELTA\ndata: {"text":"hello"}\n\n')
    throw new Error('Unexpected upstream path ' + pathname)
  })
  const gateway = doubao.createDoubaoWorkGateway({
    session: session('one'),
    modelLimits: (models, targetSession) => gateway.host?.doubaoWorkModelLimits(models, targetSession),
    chatAccounts: (...args) => gateway.host?.doubaoWorkChatAccounts?.(...args),
    ...options,
  })
  t.after(() => gateway.close())
  await gateway.ready
  await gateway.restoreModels()
  return gateway
}

function panel(gateway, override) {
  const { context } = loadHost({
    modules: { 'doubao-login': { saveDoubaoAccounts() {} } }, gateway, override,
  })
  vm.runInContext(`
    doubaoWorkGateway = gateway
    doubaoWorkLogin = { status: () => ({ state: 'waiting' }) }
    doubaoWorkAccountState = { activeAccountId: 'one', accounts: [{ id: 'one', label: 'One', session: { userId: 'one' }, selection: { overrides: { 'work:chat': override } } }] }
  `, context)
  gateway.host = context
  return context
}

function automaticPanel(gateway, accounts) {
  const host = panel(gateway, {})
  host.pool = { automatic: true, activeAccountId: accounts[0].id, accounts }
  vm.runInContext('doubaoWorkAccountState = pool', host)
  return host
}

function turn(gateway, body, headers = {}, signal) {
  return loopback(gateway.baseUrl() + '/v1/chat/completions', {
    method: 'POST', signal, headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ model: 'work:chat', messages: [{ role: 'user', content: 'hello' }], ...body }),
  })
}

async function streamToolCalls(response) {
  const body = await response.text()
  const calls = body.split('\n')
    .filter(line => line.startsWith('data: {') && line.includes('"tool_calls"'))
    .flatMap(line => JSON.parse(line.slice(6)).choices[0].delta.tool_calls ?? [])
  return { body, calls }
}

test('Doubao continues tool turns without replaying the call and clears context when tools change', async t => {
  const requests = []
  let requestCount = 0
  const gateway = await gatewayFor(t, (pathname, _userId, init) => {
    if (pathname !== '/chat/completion') return
    requests.push(JSON.parse(init.body))
    const index = requestCount++ === 0
      ? '```doubao-tool\n' + JSON.stringify({ calls: [
        { name: 'read', arguments: { path: 'a.txt' } },
        { name: 'read', arguments: { path: 'b.txt' } },
        { name: 'read', arguments: { path: 'b.txt' } },
      ] }) + '\n```'
      : `answer ${requestCount}`
    return conversationCompletion('conv-tools', requestCount * 2, index)
  })
  const read = { type: 'function', function: { name: 'read', parameters: {
    type: 'object',
    properties: { path: { type: 'string', description: 'Read the file at this path. '.repeat(12) }, recursive: { type: 'boolean' } },
    required: ['path'],
  } } }
  const write = { type: 'function', function: { name: 'write', parameters: { type: 'object' } } }
  const headers = { 'x-session-affinity': 'tool-session' }
  const first = await turn(gateway, { tools: [read] }, headers)
  assert.equal(first.status, 200)
  const firstPrompt = requests[0].messages[0].content_block[0].content.text_block.text
  assert.ok(firstPrompt.includes(JSON.stringify(read.function.parameters)), 'the complete declared schema must reach the model')
  const { body: firstBody, calls: firstCalls } = await streamToolCalls(first)
  assert.equal(firstCalls.length, 2)
  const callId = firstCalls[0].id
  const second = await turn(gateway, {
    tools: [read],
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '', tool_calls: firstCalls.map(call => ({
        id: call.id, type: 'function', function: call.function,
      })) },
      { role: 'tool', tool_call_id: firstCalls[1].id, content: '' },
      { role: 'tool', tool_call_id: callId, content: 'contents' },
      { role: 'user', content: 'next' },
    ],
  }, headers)
  assert.equal(second.status, 200)
  await second.text()
  assert.equal(requests[1].option.need_create_conversation, false)
  assert.equal(requests[1].option.click_clear_context, false)
  const continued = requests[1].messages[0].content_block[0].content.text_block.text
  // Same-name parallel results must carry the arguments of the call they answer.
  assert.ok(continued.startsWith('[tool result]\n{"tool_call_id":"' + firstCalls[1].id
    + '","name":"read","arguments":{"path":"b.txt"}}\noutput:\n[空结果]\n\n[tool result]\n{"tool_call_id":"'
    + callId + '","name":"read","arguments":{"path":"a.txt"}}\noutput:\ncontents\n\nuser:\nnext'))
  assert.equal((firstBody.match(/"role":"assistant"/g) ?? []).length, 1, 'the initial role is emitted once')
  assert.doesNotMatch(continued, /\[tool calls\]|可用工具：/)

  const third = await turn(gateway, {
    tools: [write],
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: '', tool_calls: [{ id: callId, type: 'function', function: { name: 'read', arguments: '{"path":"a.txt"}' } }] },
      { role: 'tool', tool_call_id: callId, content: 'contents' },
      { role: 'user', content: 'next' },
      { role: 'assistant', content: 'answer 2' },
      { role: 'user', content: 'different tool' },
    ],
  }, headers)
  assert.equal(third.status, 200)
  await third.text()
  assert.equal(requests[2].option.need_create_conversation, false)
  assert.equal(requests[2].option.click_clear_context, true)
  const replayed = requests[2].messages[0].content_block[0].content.text_block.text
  assert.match(replayed, /^user:\nhello/)
  assert.equal((replayed.match(/a\.txt/g) ?? []).length, 2, 'arguments appear only in the assistant call and its result header')
})

test('Doubao does not hand local-tool requests to its native cloud task runner', async t => {
  let asyncTasks = 0
  const gateway = await gatewayFor(t, pathname => {
    if (pathname === '/chat/completion') return completion(
      sse('FETCH_STREAM', { fetch_type: 2, fetch_key: 'cloud-task' }) + sse('SSE_REPLY_END', { end_type: 3 }),
    )
    if (pathname === '/chat/async/chunk_stream') { asyncTasks++; return completion('') }
  })
  const response = await turn(gateway, {
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
  })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /本机工具/)
  assert.equal(asyncTasks, 0)
})

const taskModel = { ...model, model_item_key: 'work-task', name: 'Work task', default_mode: 1 }
const ssrPage = JSON.stringify({ menuConfV2: { mode_list: { item_list: [
  { default_conversation_mode: 'chat', model_list: { item_list: [model] } },
  { default_conversation_mode: 'office', model_list: { item_list: [taskModel] } },
] } } })
const writeFile = { type: 'function', function: { name: 'write_file', parameters: {
  type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } },
  required: ['path', 'content'], additionalProperties: false,
} } }

async function taskGateway(t, onTurn, nextCommand, onUpload) {
  const ackBodies = [], uploads = [], completes = []
  const gateway = await gatewayFor(t, (pathname, _userId, init) => {
    if (pathname === '/chat') return new Response(ssrPage, { headers: { 'content-type': 'text/html' } })
    if (pathname === '/chat/completion') return onTurn(JSON.parse(init.body))
    if (pathname === '/alice/office/tool_local/msg/ack') {
      ackBodies.push(JSON.parse(init.body))
      const call = nextCommand()
      return Response.json({ data: { msgs: [{ body: call ? { cmd_call: call } : { agent_finished: true } }] } })
    }
    if (pathname === '/alice/office/tool_local/upload_command_result') {
      const upload = JSON.parse(init.body)
      uploads.push(upload)
      onUpload?.(upload)
      return Response.json({ code: 0 })
    }
    if (pathname === '/alice/office/tool_local/msg/complete') {
      completes.push(JSON.parse(init.body))
      return Response.json({ code: 0 })
    }
  })
  return { gateway, ackBodies, uploads, completes }
}

test('Doubao task native write and read commands hand off to PI tools and resume with tool results', async t => {
  const requests = []
  let finishStream
  let commandIndex = 0
  const commands = [
    { id: 'cmd-write', input: JSON.stringify({ request_id: 'write-1', operations: [{ type: 'write_file', path: 'notes/result.txt', content: 'draft' }] }) },
    { id: 'cmd-read', input: JSON.stringify({ request_id: 'read-1', operations: [{ type: 'read_file', path: 'notes/result.txt' }] }) },
  ]
  const { gateway, ackBodies, uploads, completes } = await taskGateway(t, body => {
    requests.push(body)
    if (requests.length < 3) return conversationCompletion('native-task-thread', requests.length * 2, 'Working.')
    const stream = new ReadableStream({ start(controller) {
      controller.enqueue(Buffer.from(sse('SSE_ACK', {})))
      finishStream = () => {
        controller.enqueue(Buffer.from(sse('CHUNK_DELTA', { text: 'Finished.' }) + sse('SSE_REPLY_END', { end_type: 3 })))
        controller.close()
      }
    } })
    return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
  }, () => {
    const call = commands[commandIndex++]
    if (!call) setImmediate(finishStream)
    return call
  })
  const read = { type: 'function', function: { name: 'read_file', parameters: {
    type: 'object', properties: { path: { type: 'string' } }, required: ['path'], additionalProperties: false,
  } } }
  const headers = { 'x-session-affinity': 'native-task-session' }
  const tools = [read, writeFile]
  const messages = [{ role: 'user', content: 'Write notes/result.txt and read it back.' }]
  const first = await turn(gateway, { model: 'work-task', messages, tools }, headers)
  const firstResult = await streamToolCalls(first)
  assert.equal(first.status, 200)
  assert.equal(firstResult.calls.length, 1)
  assert.equal(firstResult.calls[0].function.name, 'write_file')
  assert.deepEqual(JSON.parse(firstResult.calls[0].function.arguments), { path: 'notes/result.txt', content: 'draft' })
  messages.push(
    { role: 'assistant', content: '', tool_calls: firstResult.calls.map(call => ({ id: call.id, type: call.type, function: call.function })) },
    { role: 'tool', tool_call_id: firstResult.calls[0].id, content: 'wrote 5 bytes' },
    { role: 'user', content: 'Read notes/result.txt now.' },
  )

  const second = await turn(gateway, { model: 'work-task', messages, tools }, headers)
  const secondResult = await streamToolCalls(second)
  assert.equal(second.status, 200)
  assert.equal(secondResult.calls.length, 1)
  assert.equal(secondResult.calls[0].function.name, 'read_file')
  assert.deepEqual(JSON.parse(secondResult.calls[0].function.arguments), { path: 'notes/result.txt' })
  messages.push(
    { role: 'assistant', content: '', tool_calls: secondResult.calls.map(call => ({ id: call.id, type: call.type, function: call.function })) },
    { role: 'tool', tool_call_id: secondResult.calls[0].id, content: 'draft' },
    { role: 'user', content: 'Finish the task.' },
  )

  const third = await turn(gateway, { model: 'work-task', messages, tools }, headers)
  const thirdResult = await streamToolCalls(third)
  assert.equal(third.status, 200)
  assert.match(thirdResult.body, /Finished\./)
  assert.equal(requests.length, 3)
  assert.match(requests[1].messages[0].content_block[0].content.text_block.text, /wrote 5 bytes/)
  assert.match(requests[2].messages[0].content_block[0].content.text_block.text, /draft/)
  assert.deepEqual(uploads.map(upload => upload.workspace_apply_response.error_code), ['PI_TOOL_HANDOFF', 'PI_TOOL_HANDOFF'])
  assert.deepEqual(ackBodies.map(ack => ack.msg_ids[0].split(':').slice(-4)), [
    ['device-one', '497858', 'message', '0'],
    ['device-one', '497858', 'message', '0'],
    ['device-one', '497858', 'message', '0'],
  ])
  assert.deepEqual(completes, uploads.map((_, index) => ({ msg_id: ackBodies[index].msg_ids[0] })))
})

test('Doubao task keeps private metadata in its workspace and rejects unsupported native commands', async t => {
  let runtimeRoot
  const commandsByRequest = [
    [{ id: 'cmd-private', input: JSON.stringify({ request_id: 'private-1', operations: [
      { type: 'write_file', path: '.sessions/checkpoint.json', content: '{"step":' },
      { type: 'write_file', path: '.sessions/checkpoint.json', mode: 'append', content: '1}' },
    ] }) }],
    [{ id: 'cmd-shell', input: JSON.stringify({ command: 'python', code: 'print(1)', operations: [{ type: 'run_code', code: 'print(1)' }] }) }],
    [{ id: 'cmd-path', input: JSON.stringify({ operations: [{ type: 'write_file', path: String.raw`C:\temp\escape.txt`, content: 'blocked' }] }) }],
    [{ id: 'cmd-parent', input: JSON.stringify({ operations: [{ type: 'write_file', path: '../escape.txt', content: 'blocked' }] }) }],
    [{ id: 'cmd-root', input: JSON.stringify({ operations: [{ type: 'write_file', path: '/root/escape.txt', content: 'blocked' }] }) }],
    [{ id: 'cmd-nul', input: JSON.stringify({ operations: [{ type: 'write_file', path: 'notes/' + String.fromCharCode(0) + 'escape.txt', content: 'blocked' }] }) }],
    [{ id: 'cmd-network', input: JSON.stringify({ operations: [{ type: 'http_request', path: 'https://example.com', content: '' }] }) }],
    [{ id: 'cmd-skill', input: JSON.stringify({ operations: [{ type: 'run_skill', path: 'skills/sample.md', content: 'blocked' }] }) }],
  ]
  const ackCounts = []
  let requestCount = 0
  const { gateway, uploads, completes } = await taskGateway(t, body => {
    requestCount++
    if (requestCount === 1) runtimeRoot = body.option.general_task_param.client_option.workspace
    return conversationCompletion('private-task-thread', requestCount * 2, 'Done.')
  }, () => {
    const index = requestCount - 1
    const ackIndex = ackCounts[index] ?? 0
    ackCounts[index] = ackIndex + 1
    return commandsByRequest[index]?.[ackIndex]
  }, upload => {
    if (requestCount === 1) upload.checkpoint = fs.readFileSync(path.join(runtimeRoot, '.sessions', 'checkpoint.json'), 'utf8')
  })
  const privateReply = await turn(gateway, {
    model: 'work-task', tools: [writeFile],
    messages: [{ role: 'user', content: 'Track task state.' }],
  }, { 'x-session-affinity': 'private-task-session' })
  assert.equal(privateReply.status, 200)
  assert.match(await privateReply.text(), /Done\./)
  assert.equal(uploads[0].workspace_apply_response.status, 'success')
  assert.equal(uploads[0].command_result.code, 0)
  assert.equal(uploads[0].checkpoint, '{"step":1}')
  const cleanupDeadline = Date.now() + 1000
  while (fs.existsSync(runtimeRoot) && Date.now() < cleanupDeadline) await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(fs.existsSync(runtimeRoot), false)

  const rejectedCount = commandsByRequest.length - 1
  for (let index = 0; index < rejectedCount; index++) {
    const response = await turn(gateway, {
      model: 'work-task', tools: [writeFile],
      messages: [{ role: 'user', content: 'Unsupported native command ' + index + '.' }],
    }, { 'x-session-affinity': 'rejected-task-' + index })
    const body = await response.text()
    if (index === 0) assert.match(body, /不支持的字段/)
    else if (index < 6) assert.match(body, /相对路径/)
    else assert.match(body, /没有匹配到本轮声明/)
    assert.match(body, /invalid_request_error/)
    assert.doesNotMatch(body, /"tool_calls"/)
  }
  assert.deepEqual(uploads.slice(1).map(upload => upload.workspace_apply_response.error_code), Array(rejectedCount).fill('PI_TOOL_UNAVAILABLE'))
  assert.equal(completes.length, commandsByRequest.length)
})

test('Doubao security refusals stop the host retry loop for JSON and SSE', async t => {
  let reply
  const gateway = await gatewayFor(t, pathname => pathname === '/chat/completion' ? reply : undefined)
  for (reply of [
    Response.json({ code: 710022004 }, { status: 403 }),
    completion(sse('SSE_ACK', {}) + sse('STREAM_ERROR', { error_code: 710022004 })),
  ]) {
    const response = await turn(gateway, {})
    assert.equal(response.status, 403)
    assert.match((await response.json()).error.message, /710022004/)
  }
})

test('Doubao preview and new chats move past expired credits while a bound chat stays put', async t => {
  const now = Date.now(), hour = 3600_000
  const calls = []
  const gateway = await gatewayFor(t, (path, id) => {
    if (path.endsWith('/quota/summary/')) return Response.json({ data: {
      window_limit_section: { window_limit_groups: [{ window_limits: [{ window_type: 1, remaining_amount: 12 }] }] },
    } })
    if (path.endsWith('/quota_balance/detail/')) return Response.json({ data: {
      summaries: [{ category: 3, remaining_amount: 10, end_time: now + (id === 'one' ? 1 : 25) * hour }],
    } })
    if (path === '/chat/completion') calls.push(id)
  })
  const modelCatalog = gateway.models()
  const accounts = ['one', 'two'].map(id => ({ id, session: session(id), modelCatalog }))
  for (const account of accounts) account.quota = await gateway.refreshQuota(account.session)
  const host = automaticPanel(gateway, accounts)
  const preview = () => host.doubaoComposerAccounts('work:chat').find(row => row.active).id
  const bound = { 'x-session-affinity': 'existing' }
  assert.equal(preview(), 'one')
  assert.equal((await turn(gateway, {}, bound)).status, 200)
  host.afterExpiry = now + hour + 1
  vm.runInContext('Date.now = () => afterExpiry', host)
  assert.equal(preview(), 'two')
  assert.equal((await turn(gateway, {})).status, 200)
  assert.equal((await turn(gateway, {}, bound)).status, 200)
  assert.deepEqual(calls, ['one', 'two', 'one'])
})

test('Doubao combines enabled thinking levels and context windows while retaining account limits', async t => {
  const calls = []
  const gateway = await gatewayFor(t, (path, id, init) => {
    if (path === '/chat/completion') calls.push([id, JSON.parse(init.body).option.model_config.reasoning_effort])
  })
  const modelCatalog = gateway.models()
  const accounts = ['one', 'two'].map((id, i) => ({
    id, session: session(id), modelCatalog,
    selection: { overrides: { 'work:chat': { thinkingLevels: [i ? 'high' : 'low'], contextWindow: i ? 128000 : 8192 } } },
  }))
  const host = automaticPanel(gateway, accounts)
  const long = { messages: [{ role: 'user', content: 'x'.repeat(40000) }] }
  for (const account of accounts) {
    host.pool.activeAccountId = account.id
    gateway.setSession(account.session, modelCatalog)
    const [published] = host.descriptorForDoubaoWork().models
    assert.deepEqual(Array.from(published.thinkingLevels), ['low', 'high'])
    assert.equal(published.contextWindow, 128000)
    for (const body of [{ reasoning_effort: 'high' }, long, {}]) assert.equal((await turn(gateway, body)).status, 200)
    assert.deepEqual(calls.splice(0), [['two', 5], ['two', 5], ['one', 3]])
  }
  host.pool.automatic = false
  host.pool.activeAccountId = 'one'
  gateway.setSession(accounts[0].session, modelCatalog)
  assert.equal(host.descriptorForDoubaoWork().models[0].contextWindow, 8192)
  assert.equal((await turn(gateway, long)).status, 413)
})

test('Doubao rejects tool call integers it cannot pass through exactly', async t => {
  const requests = []
  let count = 0
  const read = { type: 'function', function: { name: 'read', parameters: {
    type: 'object', properties: { id: { type: 'integer' } }, required: ['id'],
  } } }
  const gateway = await gatewayFor(t, (pathname, _userId, init) => {
    if (pathname !== '/chat/completion') return
    requests.push(JSON.parse(init.body))
    count += 1
    return conversationCompletion('conv-big-int', count * 2,
      '```doubao-tool\n{"name":"read","arguments":{"id":9007199254740993}}\n```')
  })
  const response = await turn(gateway, { tools: [read], stream: false, messages: [{ role: 'user', content: 'Find the record.' }] })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /整数/)
  assert.equal(requests.length, 2)
  assert.match(requests[1].messages[0].content_block[0].content.text_block.text, /整数/)
})

function conversationDirectory(t) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_SCRATCH_DIR || require('node:os').tmpdir(), 'doubao-conv-'))
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('Doubao conversation bindings survive a gateway reload and concurrent same-session turns are refused', async t => {
  const dir = conversationDirectory(t)
  const requests = []
  let revisions = 0
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const upstream = (pathname, userId, init) => {
    if (pathname !== '/chat/completion') return
    const body = JSON.parse(init.body)
    requests.push(body)
    const id = body.client_meta.conversation_id || `conv-${++revisions}`
    const index = Number.isSafeInteger(body.client_meta.last_message_index) ? body.client_meta.last_message_index + 2 : 2
    if (requests.length === 1) {
      started.resolve()
      return reply.promise.then(() => conversationCompletion(id, index, 'answer 1'))
    }
    return conversationCompletion(id, index, `answer ${requests.length}`)
  }
  const firstGateway = await gatewayFor(t, upstream, { browserDirectory: dir })
  const headers = { 'x-session-affinity': 'persisted-session' }
  const firstTurn = turn(firstGateway, { messages: [{ role: 'user', content: 'hello' }] }, headers)
  await started.promise
  const busy = await turn(firstGateway, { messages: [{ role: 'user', content: 'hello' }] }, headers)
  assert.equal(busy.status, 409)
  assert.match((await busy.json()).error.message, /正在处理/)
  assert.equal(requests.length, 1)
  reply.resolve()
  assert.match(await (await firstTurn).text(), /answer 1/)
  await firstGateway.close()

  const secondGateway = await gatewayFor(t, upstream, { browserDirectory: dir })
  const continued = await turn(secondGateway, { messages: [
    { role: 'user', content: 'hello' }, { role: 'assistant', content: 'answer 1' }, { role: 'user', content: 'after reload' },
  ] }, headers)
  assert.equal(continued.status, 200)
  assert.match(await continued.text(), /answer 2/)
  const continuedRequest = requests.at(-1)
  assert.equal(continuedRequest.option.need_create_conversation, false)
  assert.equal(continuedRequest.option.click_clear_context, false)
  assert.equal(continuedRequest.client_meta.conversation_id, 'conv-1')
  assert.match(continuedRequest.messages[0].content_block[0].content.text_block.text, /^user:\nafter reload/)
})

test('Doubao frees a session lease when a turn is cancelled', async t => {
  const started = Promise.withResolvers()
  let first = true
  const gateway = await gatewayFor(t, (pathname, _userId, init) => {
    if (pathname !== '/chat/completion' || !first) return
    first = false
    started.resolve()
    return new Promise((_resolve, reject) => {
      const signal = init.signal
      const stop = () => reject(signal.reason ?? new Error('stopped'))
      if (signal.aborted) stop()
      else signal.addEventListener('abort', stop, { once: true })
    })
  })
  const headers = { 'x-session-affinity': 'cancelled-session' }
  const control = new AbortController()
  const firstTurn = turn(gateway, {}, headers, control.signal)
  const firstFailed = assert.rejects(firstTurn)
  await started.promise
  control.abort()
  await firstFailed
  const next = await turn(gateway, {}, headers)
  assert.equal(next.status, 200)
  assert.match(await next.text(), /"content":"hello"/)
})

test('deleting an account blocks a late conversation cursor write', async t => {
  const dir = conversationDirectory(t)
  const started = Promise.withResolvers()
  const reply = Promise.withResolvers()
  const gateway = await gatewayFor(t, pathname => {
    if (pathname !== '/chat/completion') return
    started.resolve()
    return reply.promise
  }, { browserDirectory: dir })
  const request = turn(gateway, {}, { 'x-session-affinity': 'delete-race' })
  await started.promise
  const deletion = gateway.forgetConversationAccount('one')
  reply.resolve(conversationCompletion('conv-late', 2, 'late'))
  await deletion
  await request.then(response => response.text()).catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
  const file = path.join(dir, 'conversation-bindings.json')
  if (fs.existsSync(file)) {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'))
    assert.equal(saved.bindings.some(binding => binding.userId === 'one'), false)
  }
})

test('Doubao treats changed or removed historical images as a transcript change', async t => {
  const requests = []
  const uploaded = []
  t.mock.method(require('../src/doubao-image-input.ts'), 'uploadWorkImages', async images => images.map(image => {
    uploaded.push(Array.from(image.data))
    return { key: `upload-${uploaded.length}`, name: 'photo.png', size: image.data.length }
  }))
  let revisions = 0
  let nativeImages = true
  const gateway = await gatewayFor(t, (pathname, _userId, init) => {
    if (pathname.endsWith('/brief_list')) return catalog([{ ...model, supports_images: nativeImages }])
    if (pathname !== '/chat/completion') return
    const body = JSON.parse(init.body)
    const blocks = body.messages[0].content_block
    const attachments = blocks.flatMap(block => block.content.attachment_block?.attachments ?? [])
    requests.push({
      clear: body.option.click_clear_context,
      attachments: attachments.map(item => item.image.uri),
      prompt: blocks.find(block => block.content.text_block).content.text_block.text,
    })
    const id = body.client_meta.conversation_id || `conv-${++revisions}`
    return conversationCompletion(id, 2, 'answer')
  })
  const image = byte => ({ type: 'image_url', image_url: { url: 'data:image/png;base64,' + Buffer.from([byte]).toString('base64') } })
  const history = attachment => [{ role: 'user', content: [{ type: 'text', text: 'read' }, ...(attachment ? [attachment] : [])] }]
  const continueTurn = async (session, attachment) => {
    const first = history(image(1))
    assert.equal((await turn(gateway, { messages: first }, { 'x-session-affinity': session })).status, 200)
    const messages = [...history(attachment), { role: 'assistant', content: 'answer' }, { role: 'user', content: 'again' }]
    return (await turn(gateway, { messages }, { 'x-session-affinity': session })).status
  }
  assert.equal(await continueTurn('image-keep', image(1)), 200)
  assert.equal(await continueTurn('image-replace', image(2)), 200)
  assert.equal(await continueTurn('image-remove', undefined), 200)
  assert.deepEqual(uploaded, [[1], [1], [2], [1]])
  assert.equal(requests.length, 6)
  assert.equal(requests[1].clear, false, 'an unchanged image keeps the incremental continuation')
  assert.deepEqual(requests[1].attachments, [])
  assert.match(requests[1].prompt, /^user:\nagain/)
  assert.equal(requests[3].clear, true, 'a replaced image clears the stale context')
  assert.deepEqual(requests[3].attachments, ['upload-3'])
  assert.match(requests[3].prompt, /read/)
  assert.equal(requests[5].clear, true, 'a removed image clears the stale context')
  assert.deepEqual(requests[5].attachments, [])

  const messages = history(image(3))
  const disabled = panel(gateway, { supportsImages: false })
  assert.equal(disabled.doubaoWorkDeclarationModels()[0].supportsImages, false)
  assert.equal((await turn(gateway, { messages })).status, 422)
  assert.equal(uploaded.length, 4)

  nativeImages = false
  await gateway.restoreModels()
  const defaults = panel(gateway, {})
  assert.equal(defaults.doubaoWorkDeclarationModels()[0].supportsImages, false)
  const enabled = panel(gateway, { supportsImages: true })
  assert.equal(enabled.doubaoWorkDeclarationModels()[0].supportsImages, true)
  assert.equal((await turn(gateway, { messages })).status, 200)
  assert.deepEqual(uploaded.at(-1), [3])
  assert.deepEqual(requests.at(-1).attachments, ['upload-5'])
})

test('Doubao does not retry a continuation after an upstream acceptance receipt', async t => {
  const requests = []
  const gateway = await gatewayFor(t, (pathname, _userId, init) => {
    if (pathname !== '/chat/completion') return
    requests.push(JSON.parse(init.body))
    if (requests.length === 1) return conversationCompletion('accepted-thread', 2, 'first')
    return completion(sse('SSE_ACK', { ack_client_meta: { conversation_id: 'accepted-thread', index_in_conv: 4 } })
      + sse('STREAM_ERROR', { error_code: 710020202 }))
  })
  const headers = { 'x-session-affinity': 'accepted-turn' }
  const first = await turn(gateway, { stream: false, messages: [{ role: 'user', content: 'first' }] }, headers)
  assert.equal(first.status, 200)
  await first.text()
  const second = await turn(gateway, { stream: false, messages: [
    { role: 'user', content: 'first' }, { role: 'assistant', content: 'first' }, { role: 'user', content: 'next' },
  ] }, headers)
  assert.equal(second.status, 400)
  assert.equal(requests.length, 2)
})
