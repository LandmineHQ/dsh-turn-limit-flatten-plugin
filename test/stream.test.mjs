import assert from 'node:assert/strict'
import test from 'node:test'

import { APPLIED, streamWithFlatten } from '../stream.js'

const settings = {
  enabled: true,
  providers: ['example-provider'],
  flattenAtSteps: 2,
  keepRecentSteps: 1,
  retryOnLimitError: true,
  retryUpstreamErrors: true,
  upstreamRetries: 3,
  upstreamRetryDelayMs: 0,
  upstreamRetryMaxDelayMs: 0,
  maxTextChars: 4000,
  maxToolChars: 1200,
  maxFlatChars: 120000,
  tracePath: '',
}

/** Collect an async iterable into an array. */
async function drain(iterable) {
  const out = []
  for await (const chunk of iterable) out.push(chunk)
  return out
}

/** Build a request transcript with `steps` assistant turns. */
function request(steps, provider = 'example-provider') {
  const messages = [{ role: 'system', content: [{ type: 'text', text: 'SYS' }] }]
  messages.push({ role: 'user', content: [{ type: 'text', text: 'start' }] })
  for (let step = 1; step <= steps; step += 1) {
    messages.push({
      role: 'assistant',
      content: [
        { type: 'text', text: `answer ${step}` },
        { type: 'tool-call', id: `c${step}`, name: 'shell', arguments: '{}' },
      ],
    })
    messages.push({ role: 'tool', toolCallId: `c${step}`, content: [{ type: 'text', text: `out ${step}` }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: `next ${step}` }] })
  }
  return { provider, model: 'example-model', sessionId: 'session-test', messages }
}

/** A fake host: records folded calls and serves a scripted stream. */
function host(retryChunks = [{ type: 'finish', reason: { kind: 'stop' } }]) {
  const calls = []
  return {
    calls,
    logger: { info() {}, warn() {} },
    trace() {},
    llm: {
      stream(options) {
        calls.push(options)
        return (async function* serve() {
          for (const chunk of retryChunks) yield chunk
        })()
      },
    },
  }
}

const passThrough = (chunks) => () =>
  (async function* serve() {
    for (const chunk of chunks) yield chunk
  })()

test('folds a long transcript before the adapter sees it', async () => {
  const fake = host()
  const options = request(3)
  let nextCalled = false
  const chunks = await drain(
    streamWithFlatten(fake, settings, options, () => {
      nextCalled = true
      return passThrough([])()
    }),
  )
  assert.equal(nextCalled, false, 'the original request is never dispatched')
  assert.equal(fake.calls.length, 1)
  assert.equal(fake.calls[0][APPLIED], true)
  assert.equal(fake.calls[0].messages.filter((m) => m.role === 'assistant').length, 1)
  assert.equal(fake.calls[0].provider, 'example-provider', 'routing fields survive the rewrite')
  assert.deepEqual(chunks, [{ type: 'finish', reason: { kind: 'stop' } }])
})

test('passes DSH file-handle text into the folded archive', async () => {
  const fake = host()
  fake.llm.fileRequestText = (ref) => `[stable handle for ${ref.name}]`
  const options = request(3)
  options.messages[1].content.push({
    type: 'file',
    attachment: { name: 'spec.md', bytes: 64, attachmentId: 'attachment-spec' },
  })
  await drain(streamWithFlatten(fake, settings, options, () => passThrough([])()))
  const archive = fake.calls[0].messages.find(
    (message) => message.role === 'user' && message.content[0].text.startsWith('【较早对话已折叠】'),
  )
  assert.match(archive.content[0].text, /stable handle for spec\.md/)
})

test('passes a short transcript through untouched', async () => {
  const fake = host()
  const scripted = [{ type: 'text-delta', index: 0, text: 'hi' }, { type: 'finish', reason: { kind: 'stop' } }]
  const chunks = await drain(streamWithFlatten(fake, settings, request(1), passThrough(scripted)))
  assert.deepEqual(chunks, scripted)
  assert.equal(fake.calls.length, 0)
})

test('retries inside the step when the gateway reports its turn limit', async () => {
  const fake = host([{ type: 'text-delta', index: 0, text: 'recovered' }, { type: 'finish', reason: { kind: 'stop' } }])
  const failure = {
    code: 'INVALID_REQUEST',
    message:
      'Example API error (400): {"code":"session_turn_limit_exceeded","message":"当前会话模型已回复 100 轮，达到上限。"}',
  }
  const scripted = [
    { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
    { type: 'finish', reason: { kind: 'error', failure } },
  ]
  const chunks = await drain(
    streamWithFlatten(fake, { ...settings, flattenAtSteps: 1000 }, request(3), passThrough(scripted)),
  )
  assert.equal(fake.calls.length, 1, 'the folded request is dispatched')
  assert.equal(fake.calls[0][APPLIED], true)
  assert.equal(chunks.at(-1).reason.kind, 'stop', 'the caller sees the recovered stream, not the failure')
  assert.ok(
    chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'recovered'),
    'the recovered content is delivered',
  )
})

test('surfaces other failures unchanged', async () => {
  const fake = host()
  const failure = { code: 'INVALID_REQUEST', message: 'bad request: unknown field' }
  const scripted = [{ type: 'finish', reason: { kind: 'error', failure } }]
  const chunks = await drain(streamWithFlatten(fake, settings, request(1), passThrough(scripted)))
  assert.deepEqual(chunks, scripted)
  assert.equal(fake.calls.length, 0)
})

test('does not retry once visible content was delivered', async () => {
  const fake = host()
  const failure = { code: 'INVALID_REQUEST', message: 'session_turn_limit_exceeded' }
  const scripted = [
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'finish', reason: { kind: 'error', failure } },
  ]
  const chunks = await drain(
    streamWithFlatten(fake, { ...settings, flattenAtSteps: 1000 }, request(3), passThrough(scripted)),
  )
  assert.equal(fake.calls.length, 0)
  assert.equal(chunks.at(-1).reason.kind, 'error')
})

test('leaves an upstream failure to the loop instead of replaying inside the attempt', async () => {
  // A replay here would reuse the failed attempt's block indices; the assembler
  // ignores deltas for a closed index, so the answer could vanish. The loop's
  // agent/request-error waterfall restarts the step with a fresh attempt instead.
  const fake = host()
  const failure = { code: 'PI_AI_ERROR', message: 'upstream_error: Upstream request failed' }
  const scripted = [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
    { type: 'finish', reason: { kind: 'error', failure } },
  ]
  const chunks = await drain(
    streamWithFlatten(fake, { ...settings, flattenAtSteps: 1000 }, request(2), passThrough(scripted)),
  )
  assert.equal(fake.calls.length, 0, 'the stream layer does not re-issue the request')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'error', failure } }, 'the loop sees the failure')
})
