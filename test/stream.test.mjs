import assert from 'node:assert/strict'
import test from 'node:test'

import { APPLIED, streamWithCompactFallback, streamWithFlatten } from '../stream.js'
import { requestContext } from '../compact.js'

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

test('leaves an upstream failure to the loop instead of replaying inside the attempt', async () => {  // A replay here would reuse the failed attempt's block indices; the assembler
  // ignores deltas for a closed index, so the answer could vanish. The loop's
  // agent/request-finish waterfall restarts the step with a fresh attempt instead.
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

test('folds a compact provider when the gateway rejects it for the turn cap anyway', async () => {
  // Compaction is a best-effort rewrite of the outgoing body. A gateway that does
  // not serve /responses/compact keeps the original request, and because the fold
  // path is bypassed for compact providers, only this fallback keeps the session
  // alive.
  const fake = host([{ type: 'text-delta', index: 0, text: 'recovered' }, { type: 'finish', reason: { kind: 'stop' } }])
  const failure = {
    code: 'INVALID_REQUEST',
    message:
      'xingchi API error (400): {"code":"session_turn_limit_exceeded","message":"当前会话模型已回复 100 轮，达到上限。"}',
  }
  const scripted = [
    { type: 'usage', usage: { inputTokens: 0, outputTokens: 0 } },
    { type: 'finish', reason: { kind: 'error', failure } },
  ]
  const options = request(3, 'xingchi')
  const compactSettings = { ...settings, providers: ['xingchi'], compactProviders: ['xingchi'], flattenAtSteps: 2 }
  const context = { provider: 'xingchi', model: 'gpt-6.1-sol', settings: compactSettings }

  const chunks = await drain(
    streamWithCompactFallback(fake, compactSettings, options, context, passThrough(scripted)),
  )

  assert.equal(fake.calls.length, 1, 'the folded request is dispatched instead of the failed one')
  assert.equal(fake.calls[0][APPLIED], true)
  assert.equal(fake.calls[0].provider, 'xingchi')
  assert.equal(chunks.at(-1).reason.kind, 'stop', 'the caller sees the recovered stream')
  assert.ok(chunks.some((chunk) => chunk.type === 'text-delta' && chunk.text === 'recovered'))
  assert.equal(requestContext.getStore(), undefined, 'the interceptor context does not leak past the attempt')
})

test('does not fold a compact provider once visible output streamed', async () => {
  const fake = host()
  const failure = { code: 'INVALID_REQUEST', message: 'session_turn_limit_exceeded' }
  const scripted = [
    { type: 'text-delta', index: 0, text: 'partial' },
    { type: 'finish', reason: { kind: 'error', failure } },
  ]
  const options = request(3, 'xingchi')
  const compactSettings = { ...settings, providers: ['xingchi'], compactProviders: ['xingchi'], flattenAtSteps: 2 }
  const chunks = await drain(
    streamWithCompactFallback(
      fake,
      compactSettings,
      options,
      { provider: 'xingchi', model: 'gpt-6.1-sol', settings: compactSettings },
      passThrough(scripted),
    ),
  )
  assert.equal(fake.calls.length, 0, 'a retry would reuse block indices the attempt already closed')
  assert.deepEqual(chunks.at(-1), { type: 'finish', reason: { kind: 'error', failure } })
})

/** Match the native summarizer: a final source-less input and purpose metadata. */
function summaryRequest(encrypted) {
  const options = request(4)
  options.messages[1].source = { kind: 'user' }
  options.messages[1].content[0].text = `TASK-${'u'.repeat(600)}`
  options.messages = options.messages.filter((message) => message.role !== 'user' || message.source?.kind === 'user')
  const checkpoint = {
    id: 'checkpoint-1', role: 'user', source: { kind: 'compact-checkpoint', compactionId: 'compact-1' },
    content: [{ type: 'text', text: `CHECKPOINT-${'c'.repeat(600)}` }],
  }
  options.messages.splice(1, 0, checkpoint)
  options.messages.splice(3, 0, {
    role: 'user', source: { kind: 'runtime-context', form: 'snapshot' },
    content: [{ type: 'text', text: 'RUNTIME SNAPSHOT' }],
  })
  for (const message of options.messages) {
    if (message.role === 'tool') message.content[0].text += '-FULL-TOOL-' + 't'.repeat(600)
    if (message.role === 'assistant' && encrypted) {
      message.content.unshift({ type: 'reasoning', encrypted: true, text: 'gAAAAAencrypted', summary: 'READABLE SUMMARY' })
    }
  }
  const instruction = { role: 'user', content: [{ type: 'text', text: 'NATIVE SUMMARY INSTRUCTION: output checkpoint only' }] }
  options.messages.push(instruction)
  return {
    ...options, purpose: 'compaction', maxTokens: 1024,
    tools: [{ name: 'read' }], toolHistory: [{ action: 'add', name: 'read' }],
    signal: new AbortController().signal,
  }
}

function assertSummaryPreserved(fake, options) {
  assert.equal(fake.calls.length, 1)
  const dispatched = fake.calls[0]
  const readable = dispatched.messages.flatMap((message) => message.content)
    .filter((block) => block.type === 'text').map((block) => block.text).join('\n')
  assert.ok(readable.includes('TASK-' + 'u'.repeat(600)))
  assert.ok(readable.includes('-FULL-TOOL-' + 't'.repeat(600)))
  assert.doesNotMatch(readable, /已截断|因总长度预算被省略|【折叠后继续执行】/)
  assert.equal(dispatched.messages.at(-1), options.messages.at(-1), 'native summary instruction remains last and unchanged')
  const checkpoint = options.messages.find((message) => message.source?.kind === 'compact-checkpoint')
  assert.ok(dispatched.messages.includes(checkpoint), 'checkpoint remains the same object')
  for (const key of ['purpose', 'maxTokens', 'tools', 'toolHistory', 'signal', 'provider', 'model', 'sessionId']) {
    assert.equal(dispatched[key], options[key], `request ${key} survives dispatch`)
  }
}

for (const encrypted of [false, true]) {
  test(`preserves native summarization input through ${encrypted ? 'full encrypted reset' : 'ordinary folding'}`, async () => {
    const fake = host()
    const options = summaryRequest(encrypted)
    const smallBudget = { ...settings, flattenAtSteps: 4, keepRecentSteps: 2, maxTextChars: 8, maxToolChars: 8, maxFlatChars: 40 }
    await drain(streamWithFlatten(fake, smallBudget, options, passThrough([])))
    assertSummaryPreserved(fake, options)
    assert.equal(fake.calls[0].messages.filter((message) => message.role === 'assistant').length, encrypted ? 0 : 2)
  })
}

test('preserves native summarization input through the compact failure fallback', async () => {
  const fake = host()
  const options = summaryRequest(true)
  const smallBudget = { ...settings, maxTextChars: 8, maxToolChars: 8, maxFlatChars: 40 }
  const failure = { code: 'INVALID_REQUEST', message: 'session_turn_limit_exceeded' }
  await drain(streamWithCompactFallback(
    fake, smallBudget, options,
    { provider: options.provider, model: options.model, settings: smallBudget },
    passThrough([{ type: 'finish', reason: { kind: 'error', failure } }]),
  ))
  assertSummaryPreserved(fake, options)
})

test('passes damaged tool history through with a warning instead of orphaning results', async () => {
  const fake = host()
  const warnings = []
  fake.logger.warn = (message) => warnings.push(message)
  const options = request(3)
  options.messages.find((message) => message.role === 'tool').toolCallId = 'unmatched'
  const scripted = [{ type: 'finish', reason: { kind: 'stop' } }]
  const chunks = await drain(streamWithFlatten(fake, settings, options, passThrough(scripted)))
  assert.deepEqual(chunks, scripted)
  assert.equal(fake.calls.length, 0)
  assert.ok(warnings.some((message) => message.includes('unmatched tool result')))
})
