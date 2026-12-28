const assert = require('node:assert/strict')
const { test } = require('node:test')
require('./ts-loader.cjs')
const { createTraeGateway } = require('../src/trae-gateway.ts')
const { createQoderGateway } = require('../src/qoder-gateway.ts')
const { createWorkBuddyShim } = require('../src/shim.ts')
const http = require('node:http')
const { createLoopbackServer, guardsPass } = require('../src/loopback.ts')

const MODEL = 'fixture-model'
const identity = { machineId: 'fixture-machine', deviceId: 'fixture-device', platform: 'win32' }

function traeCredential(id, expiresAtMs = Date.now() + 3_600_000) {
  return { accessToken: id, userId: id, host: '', edition: 'cn', source: 'desktop', expiresAtMs }
}

function qoderCredential(id, expiresAtMs = Date.now() + 3_600_000) {
  return { userID: id, token: id, expiresAtMs }
}

function tokenFrom(init) {
  const headers = init?.headers || {}
  const user = headers['Cosy-User'] || headers['cosy-user']
  if (user !== undefined) return String(user)
  const authorization = headers.Authorization || headers.authorization || ''
  return String(authorization).split(' ').pop()
}

function traeDirectory(target, init) {
  if (target.includes('/models?functions=')) {
    return Response.json({ data: { list: [{
      function: 'solo_agent',
      models: [{ name: MODEL, config_source: 1, context_window_tokens: { dev: 128000 } }],
    }] } })
  }
  if (!target.includes('/get_detail_param')) return
  const { function: route } = JSON.parse(init.body)
  if (route !== 'solo_agent') return Response.json({ config_info_list: [] })
  return Response.json({ config_info_list: [{
    config_name: MODEL,
    display_config: { display_name: 'Fixture', multimodal: false },
    context_window_tokens: { dev: 128000 },
    model_detail_list: [{ max_tokens: 32000, prompt_max_tokens: 96000 }],
  }] })
}

function qoderDirectory(target) {
  if (!target.includes('/algo/api/v2/model/list')) return
  return Response.json({ chat: [{
    key: MODEL,
    display_name: 'Fixture',
    is_vl: false,
    context_config: { standard: { token_count: 128000 } },
  }] })
}

const trae = options => createTraeGateway({ port: 0, identity: async () => identity, ...options })
const qoder = options => createQoderGateway({ port: 0, region: 'cn', ...options })

async function warm(t, gateway) {
  t.after(() => gateway.close())
  await gateway.ready
  const response = await fetch(`${gateway.baseUrl()}/v1/models`)
  assert.equal(response.status, 200)
  const body = await response.json()
  assert.deepEqual(body.data.map(row => row.id), [MODEL])
}

async function chat(t, gateway) {
  await warm(t, gateway)
  const response = await fetch(`${gateway.baseUrl()}/v1/chat/completions`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }] }),
  })
  assert.equal(response.status, 200)
  await response.text()
}

for (const [name, create, credential, directory, chatPath, stream] of [
  ['Trae', trae, traeCredential, traeDirectory, 'llm_utils_chat',
    'event: output\ndata: {"response":"ok"}\n\n'],
  ['Qoder', qoder, qoderCredential, qoderDirectory, '/algo/api/v2/service/pro/sse/',
    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'],
]) {
  test(`${name} skips credentials with an explicit past expiry while reading the directory`, async t => {
    const directoryTokens = []
    const gateway = create({
      credentials: async () => [credential('expired', Date.now() - 1), credential('live')],
      fetchImpl: async (url, init) => {
        const response = directory(String(url), init)
        if (!response) throw new Error('unexpected chat')
        if (!String(url).includes('/models?functions=')) directoryTokens.push(tokenFrom(init))
        return response
      },
    })
    await warm(t, gateway)
    assert.ok(directoryTokens.length > 0)
    assert.ok(directoryTokens.every(token => token === 'live'))
  })

  test(`${name} retries a failed request only with accounts still present in the current pool`, async t => {
    const enabled = new Set(['A', 'B', 'C'])
    const attempts = []
    const purposes = []
    const gateway = create({
      credentials: async purpose => {
        purposes.push(purpose)
        return Array.from(enabled, id => credential(id))
      },
      fetchImpl: async (url, init) => {
        const response = directory(String(url), init)
        if (response) return response
        if (!String(url).includes(chatPath)) throw new Error('unexpected upstream request')
        const token = tokenFrom(init)
        attempts.push(token)
        if (token === 'A') {
          enabled.delete('B')
          return new Response('rate limited', { status: 429, headers: { 'retry-after': '1' } })
        }
        return new Response(stream, { headers: { 'content-type': 'text/event-stream' } })
      },
    })
    await chat(t, gateway)
    assert.deepEqual(attempts, ['A', 'C'])
    assert.equal(purposes.filter(purpose => purpose === 'chat').length, 1)
  })
}

const SENTINEL = 'UPSTREAM_ECHO_SENTINEL_user prompt excerpt'
const encoder = new TextEncoder()

test('upstream chat failure details reach the client but not the host log', async () => {
  const body = { model: MODEL, messages: [{ role: 'user', content: 'hello' }] }

  const cases = [
    ['workbuddy', async logger => createWorkBuddyShim({
      port: 0,
      pool: {
        acquire: async () => ({ id: 'fixture', label: 'Fixture', credential: { domain: 'codebuddy.cn' } }),
        available: () => [{ id: 'fixture', label: 'Fixture', credential: { domain: 'codebuddy.cn' } }],
        list: () => [],
      },
      catalog: { visible: () => [{ id: MODEL }], current: () => [{ id: MODEL }] },
      client: {
        prepareChatBody: raw => raw,
        chatStream: async () => {
          let sent = false
          return { ok: true, response: new Response(new ReadableStream({
            pull(controller) {
              if (sent) controller.error(new Error(SENTINEL))
              else {
                sent = true
                controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\n'))
              }
            },
          }, { highWaterMark: 0 })) }
        },
      },
      logger,
    })],
    ['trae', logger => trae({
      credentials: async () => [traeCredential('fixture')],
      logger,
      fetchImpl: async (url, init) => {
        const directory = traeDirectory(String(url), init)
        if (directory) return directory
        return new Response(`event: output\ndata: {"response":"partial"}\n\nevent: error\ndata: {"code":4001,"message":"${SENTINEL}"}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })],
    ['qoder', logger => qoder({
      credentials: async () => [qoderCredential('fixture')],
      logger,
      fetchImpl: async url => {
        const directory = qoderDirectory(String(url))
        if (directory) return directory
        return new Response(`data: {"choices":[{"delta":{"content":"partial"},"finish_reason":null}]}\n\ndata: {"code":"1210","message":"${SENTINEL}"}\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        })
      },
    })],
  ]

  for (const [name, create] of cases) {
    const logs = []
    const logger = { info() {}, warn: (...args) => logs.push(args.map(String).join(' ')), error() {} }
    const gateway = await create(logger)
    try {
      await gateway.ready
      const response = await fetch(`${gateway.baseUrl()}/v1/chat/completions`, {
        method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' }, body: JSON.stringify(body),
      })
      const responseText = await response.text()
      assert.equal(response.status, 200, `${name}: the stream already began before the upstream refusal: ${responseText}`)
      assert.ok(responseText.includes(SENTINEL), `${name}: the response still carries the upstream's refusal`)
      await new Promise(resolve => setImmediate(resolve))
      assert.ok(logs.length > 0, `${name}: a mid-stream failure must still be logged`)
      assert.equal(logs.join('\n').includes(SENTINEL), false, `${name}: upstream content must not enter host logs`)
    } finally {
      await gateway.close()
    }
  }
})

test('upstream credentials echoed in an internal failure are redacted before reaching the client', async () => {
  const secrets = ['SECRET-TOKEN-123456789', 'SECRET-JWT-987654321', 'SECRET-REFRESH-123456']
  const server = createLoopbackServer({
    port: 0,
    label: 'redaction test',
    handle: () => {
      throw new Error(`Authorization: Bearer ${secrets[0]}; Cloud-IDE-JWT ${secrets[1]}; X-Refresh-Token: ${secrets[2]}`)
    },
  })
  await server.ready
  try {
    const response = await fetch(server.baseUrl())
    const text = await response.text()
    assert.equal(response.status, 500)
    for (const secret of secrets) assert.equal(text.includes(secret), false)
    assert.match(text, /\[redacted\]/)
  } finally {
    await server.close()
  }
})

async function guardServer(t) {
  const server = createLoopbackServer({
    port: 0,
    label: 'guard test',
    handle: (req, res) => {
      if (!guardsPass(req, res)) return
      res.writeHead(200, { 'content-type': 'text/plain' })
      res.end('ok')
    },
  })
  t.after(() => server.close())
  await server.ready
  return server
}

function request(port, headers) {
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: '127.0.0.1', port, path: '/', headers }, res => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', chunk => { text += chunk })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('error', reject)
    req.end()
  })
}

test('loopback guards refuse foreign hosts, foreign origins, cross-site requests and invalid bearers', async t => {
  const server = await guardServer(t)
  const port = server.port()
  const ok = await request(port, { host: '127.0.0.1', authorization: 'Bearer fixture' })
  assert.deepEqual(ok, { status: 200, text: 'ok' })

  const host = await request(port, { host: 'evil.example' })
  assert.equal(host.status, 403)
  assert.match(host.text, /host_not_allowed/)

  const origin = await request(port, { host: '127.0.0.1', origin: 'http://evil.example' })
  assert.equal(origin.status, 403)
  assert.match(origin.text, /origin_not_allowed/)

  const crossSite = await request(port, { host: '127.0.0.1', 'sec-fetch-site': 'cross-site' })
  assert.equal(crossSite.status, 403)
  assert.match(crossSite.text, /origin_not_allowed/)

  const bearer = await request(port, { host: '127.0.0.1', authorization: 'Basic fixture' })
  assert.equal(bearer.status, 401)
  assert.match(bearer.text, /unauthorized/)
})
