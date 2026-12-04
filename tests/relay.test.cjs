/**
 * Regressions for the vendor relay seams.
 *
 * The cases that cost a turn each: a failure the client
 * could not finish on, a status that was thrown away, a credential echoed into a
 * response body. Each one is stated as the observable the client sees.
 */
const assert = require('node:assert/strict')
const { test } = require('node:test')
const encoder = new TextEncoder()

/** A readable whose failure is whatever the fixture says it is. */
function failingSource(failure, opening) {
  const state = { cancelled: false }
  const stream = new ReadableStream({
    start(controller) {
      if (opening !== undefined) controller.enqueue(encoder.encode(opening))
      controller.error(failure)
    },
    cancel() { state.cancelled = true },
  })
  return { stream, state }
}

test('queue and progress frames keep the downstream stream alive', async () => {
  const { bridgeTraeStream } = require('../lib/trae-shim')
  const { bridgeQoderStream } = require('../lib/qoder-shim')
  const cases = [
    ['trae', bridgeTraeStream,
      'event: request_wait_in_queue\ndata: {"position":2}\n\n'
      + 'event: progress_notice\ndata: {"state":"working"}\n\n'
      + 'event: output\ndata: {"response":"ok","finish_reason":"stop"}\n\n'],
    ['qoder', bridgeQoderStream,
      'data: {"foo":"bar"}\n\n'
      + 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n'],
  ]
  for (const [name, bridge, wire] of cases) {
    const body = await new Response(bridge(new Response(wire).body, 'fixture-model')).text()
    assert.ok(body.includes(': keepalive'), `${name}: a silent wait must carry a keepalive comment`)
    assert.ok(body.includes('"content":"ok"'), `${name}: the real output still reaches the client`)
  }
})

test('an in-band stream error never carries a credential', async () => {
  const { bridgeTraeStream } = require('../lib/trae-shim')
  const { bridgeQoderStream } = require('../lib/qoder-shim')
  const secret = 'abcDEF123+/=ghiJKL456.mnoPQR789'

  for (const [name, bridge, opening] of [
    ['trae', bridgeTraeStream, 'event: output\ndata: {"response":"hello"}\n\n'],
    ['qoder', bridgeQoderStream, 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'],
  ]) {
    let sent = false
    const source = new ReadableStream({
      pull(controller) {
        if (!sent) {
          sent = true
          controller.enqueue(encoder.encode(opening))
          return
        }
        controller.error(new Error(`upstream said: X-Ide-Token ${secret}`))
      },
    })
    const failures = []
    const body = await new Response(
      bridge(source, 'fixture-model', { onFailure: (error) => failures.push(error) }),
    ).text()

    assert.ok(body.includes('"content":"hello"'), `${name}: the first content reaches the client before the failure`)
    assert.equal(body.includes(secret), false, `${name}: a credential leaked into the in-band error frame`)
    // A missing terminator left the caller with a stream only a timeout could
    // end, which is the whole shape of the bug.
    assert.match(body, /"error":\{"message":/, `${name}: the failure must be reported in-band`)
    assert.match(body, /"finish_reason"/, `${name}: a finish chunk is required`)
    assert.ok(body.includes('data: [DONE]'), `${name}: the terminator is required`)
    assert.equal(failures.length, 1, `${name}: the real failure must reach the caller`)
  }
})

test('a bridge that stops early releases its upstream reader', async () => {
  const { bridgeTraeStream } = require('../lib/trae-shim')
  const { bridgeQoderStream } = require('../lib/qoder-shim')

  for (const [name, bridge, opening] of [
    ['trae', bridgeTraeStream, 'event: output\ndata: {"response":"hello"}\n\n'],
    ['qoder', bridgeQoderStream, 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n'],
  ]) {
    for (const stop of ['hangup', 'oversized line']) {
      let released = false
      const source = new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode(opening))
          if (stop === 'oversized line') {
            // One line with no newline in it: the decoder's own guard throws,
            // which is a bridge failure rather than an upstream one.
            controller.enqueue(encoder.encode('data: ' + 'x'.repeat(65 * 1024 * 1024)))
          }
        },
        pull() { return new Promise(() => {}) },
        cancel() { released = true },
      })
      const reader = bridge(source, 'fixture-model', {}).getReader()
      await reader.read()
      if (stop === 'hangup') await reader.cancel()
      else {
        // Drain until the decoder gives up, so its cleanup path is the one
        // under test rather than the caller's.
        for (let i = 0; i < 8; i++) {
          const next = await reader.read().catch(() => ({ done: true }))
          if (next.done) break
        }
      }
      assert.equal(released, true, `${name}/${stop}: the upstream reader must be released`)
    }
  }
})

test('a bridge that finishes normally releases its upstream reader', async () => {
  const { bridgeTraeStream } = require('../lib/trae-shim')
  const { bridgeQoderStream } = require('../lib/qoder-shim')

  for (const [name, bridge, wire] of [
    ['trae', bridgeTraeStream, 'event: output\ndata: {"response":"hello"}\n\nevent: done\ndata: {}\n\n'],
    ['qoder', bridgeQoderStream, 'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'],
  ]) {
    const source = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode(wire))
        controller.close()
      },
    })
    const decoder = new TextDecoder()
    const reader = bridge(source, 'fixture-model', {}).getReader()
    let text = ''
    for (;;) {
      const next = await reader.read()
      if (next.done) break
      text += decoder.decode(next.value)
    }
    assert.match(text, /hello/, `${name}: the reply must reach the client`)
    // The bridge's `finally` runs after it closes its controller, so the
    // release lands a tick after the caller sees EOF.
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(source.locked, false, `${name}: a finished turn must still release the upstream reader`)
  }
})

test('a Trae failure frame is redacted before it leaves the gateway', () => {
  const { describeTraeFailure } = require('../lib/trae-shim')
  const secret = 'abcDEF123+/=ghiJKL456.mnoPQR789'
  for (const failure of [
    { code: 4001, message: 'Cloud-IDE-JWT ' + secret },
    { code: 4001, message: 'Login expired', extra: { 'accessToken': secret } },
    { code: 4001, message: '', extra: 'X-Ide-Token: ' + secret },
  ]) {
    const out = describeTraeFailure(failure)
    assert.equal(out.includes(secret), false, 'a credential leaked from: ' + JSON.stringify(failure))
    assert.match(out, /\[redacted\]/, 'the credential must be replaced, not merely dropped')
  }
})

test('a peek that fails releases the upstream reader', async () => {
  const { openTraeResponse } = require('../lib/trae-shim')
  const { openQoderResponse } = require('../lib/qoder-shim')

  for (const [name, open] of [['trae', openTraeResponse], ['qoder', openQoderResponse]]) {
    // A line with no newline in it makes the decoder throw on its own guard.
    // That is the way a peek fails while the stream is still live, and so the
    // one where releasing the reader is the plugin's responsibility: a stream
    // the upstream already errored is destroyed, and cancelling it reaches
    // nothing.
    let closed = false
    const endless = new ReadableStream({
      start(controller) { controller.enqueue(encoder.encode('data: ' + 'x'.repeat(65 * 1024 * 1024))) },
      pull() { return new Promise(() => {}) },
      cancel() { closed = true },
    })
    await assert.rejects(
      () => open(new Response(endless, { status: 200 }), 'fixture-model'),
      /without a newline/,
      `${name}: an unterminated line must stop the peek`,
    )
    assert.equal(closed, true, `${name}: a peek the decoder gave up on must release the reader`)
  }
})

test('a truncated refusal body keeps the status the upstream chose', async () => {
  const { openTraeResponse } = require('../lib/trae-shim')
  const { openQoderResponse } = require('../lib/qoder-shim')

  for (const [name, open, message] of [
    ['trae', openTraeResponse, 'Trae SOLO returned HTTP 429'],
    ['qoder', openQoderResponse, 'Qoder returned HTTP 429'],
  ]) {
    const { stream } = failingSource(new Error('socket reset'), '{"error":{"message":"rate limited"')
    const relayed = await open(new Response(stream, { status: 429 }), 'fixture-model')
    assert.equal(relayed.status, 429, `${name}: the upstream status must survive a truncated body`)
    const body = await relayed.json()
    assert.ok(body.error.message.includes(message), `${name}: the status text must survive too`)
  }
})

test('an endless refusal body is bounded and its echo is redacted', async () => {
  const { openTraeResponse } = require('../lib/trae-shim')
  const secret = 'abcdef1234567890'
  let cancelled = false
  const endless = new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(`{"error":{"message":"Cloud-IDE-JWT ${secret} rejected"`))
      // Never closes and never resolves a further read.
    },
    pull() { return new Promise(() => {}) },
    cancel() { cancelled = true },
  })
  const started = Date.now()
  const relayed = await openTraeResponse(new Response(endless, { status: 401 }), 'fixture-model', { refusalReadMs: 50 })
  const elapsed = Date.now() - started
  assert.equal(relayed.status, 401, 'the status the upstream chose must survive')
  const body = await relayed.json()
  assert.equal(body.error.message.includes(secret), false, 'the echoed credential must not ride out')
  assert.match(body.error.message, /\[redacted\]/, 'and must be replaced, not merely dropped')
  assert.equal(elapsed < 2000, true, `the refusal read took ${elapsed}ms instead of its bound`)
  assert.equal(cancelled, true, 'the abandoned body must be cancelled, or its socket stays open')
})

test('a Qoder failure nested under details keeps the message a user can act on', () => {
  const { unwrapFailure } = require('../lib/qoder-sse')
  const nested = unwrapFailure({ errorCode: '10605', message: 'Login expired', details: { reqId: 1 } })
  assert.equal(nested.code, '10605')
  assert.equal(nested.detail, 'Login expired')
  // With no message anywhere on the way down, the object is still a better
  // description than an empty string.
  assert.equal(unwrapFailure({ code: '1', details: { reqId: 7 } }).detail, '{"reqId":7}')
})

/**
 * A daily-limit frame's retry hint is read from wherever the frame carries it.
 *
 * The quota branch reads the hint, and a frame that reports the wait only
 * inside its message - how Qoder writes a daily-limit refusal - came back with
 * none, so the pool retried at once and collected the same refusal from every
 * account in turn.
 */
test('a Qoder retry hint is read from wherever the frame carries it', () => {
  const { retryAfterSecondsOf } = require('../lib/qoder-sse')
  assert.equal(retryAfterSecondsOf({ retryAfterSeconds: 120 }), 120)
  assert.equal(retryAfterSecondsOf({ message: JSON.stringify({ retryAfterSeconds: 45 }) }), 45)
  // A carried zero is the decoder's "no hint" placeholder, not a zero-second
  // wait, so the nested answer must still be consulted.
  assert.equal(retryAfterSecondsOf({
    retryAfterSeconds: 0, message: JSON.stringify({ retryAfterSeconds: 45 }),
  }), 45)
  assert.equal(retryAfterSecondsOf({ message: 'no hint here' }), 0)
})

test('a Qoder acknowledgement frame with words is not a refusal', () => {
  const { decodeQoderFrame } = require('../lib/qoder-sse')
  for (const frame of ['{"code":0,"message":"success"}', '{"code":200,"message":"ok"}', '{"code":"0","message":"ok"}']) {
    const decoded = decodeQoderFrame(frame)
    assert.equal(decoded.type, 'unknown', `${frame} must not be a failure`)
  }
  // A business code in the error spelling still means what it says.
  assert.equal(decodeQoderFrame('{"errorCode":"10605","message":"Login expired"}').type, 'failure')
})

test('a Qoder refusal beside a body wrapper still counts', () => {
  const { decodeQoderFrame } = require('../lib/qoder-sse')
  const stringBody = decodeQoderFrame('{"body":"{\\"choices\\":[]}","errorCode":"105","message":"TOKEN_EXPIRE"}')
  assert.equal(stringBody.type, 'failure')
  assert.equal(stringBody.code, '105')
  assert.match(stringBody.detail, /TOKEN_EXPIRE/)
  const objectBody = decodeQoderFrame('{"body":{"choices":[]},"code":401,"message":"Login expired"}')
  assert.equal(objectBody.type, 'failure')
  assert.equal(objectBody.code, '401')
  // The wrapper's content still wins when the envelope carries no refusal.
  assert.equal(decodeQoderFrame('{"body":"{\\"choices\\":[{\\"delta\\":{\\"content\\":\\"hi\\"}}]}"}').type, 'chunk')
})

test('a truncated tool-call turn keeps the upstream finish_reason', async () => {
  const { bridgeQoderStream } = require('../lib/qoder-shim')
  const { bridgeTraeStream } = require('../lib/trae-shim')
  const encoder = new TextEncoder()
  const toolCall = { index: 0, id: 'call_1', type: 'function', function: { name: 'read_file', arguments: '{"path":' } }

  const qoderBody = await new Response(bridgeQoderStream(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: [toolCall] }, finish_reason: null }] })}\n\n` +
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'length' }] })}\n\n`,
      ))
      controller.close()
    },
  }), 'fixture-model')).text()
  assert.match(qoderBody, /"finish_reason":"length"/, 'qoder must not turn a truncated turn into a tool-call turn')
  assert.match(qoderBody, /"tool_calls"/, 'the tool call itself still reaches the client')

  const traeBody = await new Response(bridgeTraeStream(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode(
        `data: ${JSON.stringify({ response: '', tool_calls: [toolCall], finish_reason: 'length' })}\n\n`,
      ))
      controller.close()
    },
  }), 'fixture-model')).text()
  assert.match(traeBody, /"finish_reason":"length"/, 'trae must not turn a truncated turn into a tool-call turn')
})
/**
 * The rule itself: only `stop` and silence lose to the tool-call verdict.
 */
test('only a stop verdict is replaced by tool_calls', () => {
  const { openAIFinishReason } = require('../lib/loopback')
  assert.equal(openAIFinishReason('stop', true), 'tool_calls')
  assert.equal(openAIFinishReason(undefined, true), 'tool_calls')
  assert.equal(openAIFinishReason('', true), 'tool_calls')
  assert.equal(openAIFinishReason('length', true), 'length')
  assert.equal(openAIFinishReason('content_filter', true), 'content_filter')
  assert.equal(openAIFinishReason('stop', false), 'stop')
  assert.equal(openAIFinishReason(undefined, false), 'stop')
})
