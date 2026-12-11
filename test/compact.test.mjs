import assert from 'node:assert/strict'
import test from 'node:test'

import {
  countModelRuns,
  createCompactFetch,
  planCompact,
  prepareCompactInput,
  runStreamInContext,
  toCompactUrl,
  usesRemoteCompact,
} from '../compact.js'

/** Build a realistic OpenAI Responses `input` array with encrypted reasoning and tool calls. */
function responsesInput(runs) {
  const items = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'initial prompt' }] }]
  for (let step = 1; step <= runs; step += 1) {
    items.push(
      {
        type: 'reasoning',
        id: `rs_${step}`,
        summary: [],
        encrypted_content: `gAAAAAB_encrypted_reasoning_${step}`,
      },
      {
        type: 'function_call',
        id: `fc_${step}`,
        call_id: `call_${step}`,
        name: 'shell',
        arguments: `{"step":${step}}`,
      },
      {
        type: 'function_call_output',
        call_id: `call_${step}`,
        output: `tool output ${step}`,
      },
    )
    if (step % 3 === 0) {
      items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: `follow-up after ${step}` }] })
    }
  }
  items.push({ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'CURRENT QUESTION' }] })
  return items
}

test('usesRemoteCompact checks per-provider opt-in and wildcard', () => {
  assert.equal(usesRemoteCompact({ compactProviders: [] }, 'openai'), false)
  assert.equal(usesRemoteCompact({ compactProviders: ['openai'] }, 'openai'), true)
  assert.equal(usesRemoteCompact({ compactProviders: ['openai'] }, 'anthropic'), false)
  assert.equal(usesRemoteCompact({ compactProviders: ['*'] }, 'anything'), true)
})

test('counts contiguous reasoning + assistant + tool-call items as one model run', () => {
  const input = responsesInput(5)
  assert.equal(countModelRuns(input), 5)
  assert.equal(
    countModelRuns([
      { type: 'compaction', id: 'cmp_1', encrypted_content: 'gAAAAAB...' },
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'checking' }] },
      { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: 'ok' },
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] },
    ]),
    2,
  )
})

test('derives /responses/compact URLs while ignoring non-responses endpoints', () => {
  assert.equal(toCompactUrl('https://api.openai.com/v1/responses'), 'https://api.openai.com/v1/responses/compact')
  assert.equal(
    toCompactUrl('https://gw.example.com/openai/v1/responses/?api-version=2025-04-01'),
    'https://gw.example.com/openai/v1/responses/compact?api-version=2025-04-01',
  )
  assert.equal(toCompactUrl('https://api.openai.com/v1/responses/compact'), null)
  assert.equal(toCompactUrl('https://api.openai.com/v1/chat/completions'), null)
})

test('plans quantized splits and keeps triggering user messages with the uncompacted tail', () => {
  const input = responsesInput(12)
  const plan = planCompact({ flattenAtSteps: 10, keepRecentSteps: 3 }, input)
  assert.notEqual(plan, null)
  // stride = 7, reach = 9 -> compactedRuns = 7, keptRuns = 5
  assert.equal(plan.compactedRuns, 7)
  assert.equal(plan.keptRuns, 5)
  assert.equal(countModelRuns(plan.prefix), 7)
  assert.equal(countModelRuns(plan.tail), 5)
  assert.deepEqual([...plan.prefix, ...plan.tail], input)

  // Step 6 has a user message right after it, preceding step 7.
  const aligned = planCompact({ flattenAtSteps: 9, keepRecentSteps: 3 }, responsesInput(9))
  assert.equal(aligned.compactedRuns, 6)
  assert.equal(aligned.tail[0].role, 'user', 'preceding user turn stays attached to the kept tail')
  assert.equal(aligned.tail[0].content[0].text, 'follow-up after 6')
})

test('supports keepRecentSteps = 0 for full compaction while preserving trailing user prompt', () => {
  const input = responsesInput(5)
  const plan = planCompact({ flattenAtSteps: 5, keepRecentSteps: 0 }, input)
  assert.notEqual(plan, null)
  assert.equal(plan.compactedRuns, 5)
  assert.equal(plan.keptRuns, 0)
  assert.equal(plan.tail.length, 1)
  assert.equal(plan.tail[0].content[0].text, 'CURRENT QUESTION')
})

test('strips configuration_update items for /responses/compact and merges the latest update', () => {
  const { compactInput, latestConfigUpdate } = prepareCompactInput([
    { type: 'message', role: 'user', content: 'start' },
    { type: 'configuration_update', reasoning: { effort: 'high' } },
    { type: 'reasoning', id: 'rs_1', encrypted_content: 'enc' },
    { type: 'configuration_update', text: { format: { type: 'json_object' } } },
  ])
  assert.equal(compactInput.length, 2)
  assert.ok(compactInput.every((item) => item.type !== 'configuration_update'))
  assert.deepEqual(latestConfigUpdate, {
    type: 'configuration_update',
    reasoning: { effort: 'high' },
    text: { format: { type: 'json_object' } },
  })
})

test('proactively calls /responses/compact, forwards auth + encrypted reasoning, and caches prefix', async () => {
  const calls = []
  const compactFetch = createCompactFetch({
    baseFetch: async (url, init) => {
      const headers = new Headers(init?.headers)
      const body = JSON.parse(init.body)
      calls.push({ url: String(url), auth: headers.get('authorization'), body })
      if (String(url).endsWith('/responses/compact')) {
        return Response.json({
          id: 'resp_cmp_1',
          object: 'response.compaction',
          output: [
            { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'initial prompt' }] },
            { type: 'compaction', id: 'cmp_1', encrypted_content: 'gAAAAAB_compacted_state' },
          ],
        })
      }
      return Response.json({ id: 'resp_ok', output: [] })
    },
  })

  const settings = { compactProviders: ['openai'], flattenAtSteps: 5, keepRecentSteps: 2, retryOnLimitError: true }
  const ctx = { provider: 'openai', model: 'gpt-6.2-astra', sessionId: 'sess-1', settings }

  // Step 5 hits the first quantized boundary (compactedRuns = 3, keptRuns = 2).
  const step5Input = responsesInput(5)
  const res1 = await (async () => {
    const out = []
    for await (const chunk of runStreamInContext(ctx, async function* () {
      const r = await compactFetch('https://api.openai.com/v1/responses', {
        method: 'POST',
        headers: { Authorization: 'Bearer sk-test', 'Content-Type': 'application/json' },
        body: JSON.stringify({ model: 'gpt-6.2-astra', instructions: 'Be concise.', input: step5Input }),
      })
      yield await r.json()
    })) {
      out.push(chunk)
    }
    return out[0]
  })()
  assert.equal(res1.id, 'resp_ok')
  assert.equal(calls.length, 2, 'one /responses/compact call followed by one /responses call')
  assert.equal(calls[0].url, 'https://api.openai.com/v1/responses/compact')
  assert.equal(calls[0].auth, 'Bearer sk-test')
  assert.equal(calls[0].body.instructions, 'Be concise.')
  assert.ok(
    calls[0].body.input.some((item) => item.type === 'reasoning' && item.encrypted_content === 'gAAAAAB_encrypted_reasoning_1'),
    'encrypted reasoning is sent intact to /responses/compact',
  )
  assert.equal(calls[1].url, 'https://api.openai.com/v1/responses')
  assert.equal(calls[1].body.input[1].type, 'compaction')
  assert.equal(calls[1].body.input[1].encrypted_content, 'gAAAAAB_compacted_state')
  assert.equal(countModelRuns(calls[1].body.input), 2, 'only the uncompacted tail remains as model runs')

  // Step 6 stays on the same boundary (compactedRuns = 3, keptRuns = 3) -> prefix cache hit!
  const step6Input = responsesInput(6)
  for await (const _ of runStreamInContext(ctx, async function* () {
    await compactFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { Authorization: 'Bearer sk-test', 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.2-astra', instructions: 'Be concise.', input: step6Input }),
    })
    yield true
  })) {
    // drained
  }
  assert.equal(calls.length, 3, 'cache hit skips /responses/compact and sends /responses directly')
  assert.equal(calls[2].url, 'https://api.openai.com/v1/responses')
  assert.equal(calls[2].body.input[1].encrypted_content, 'gAAAAAB_compacted_state')
  assert.equal(countModelRuns(calls[2].body.input), 3)
})

test('ignores requests outside context or for providers without remote compact enabled', async () => {
  const seen = []
  const compactFetch = createCompactFetch({
    baseFetch: async (url, init) => {
      seen.push({ url: String(url), body: JSON.parse(init.body) })
      return Response.json({ ok: true })
    },
  })

  const longInput = responsesInput(10)
  // Outside runStreamInContext -> completely untouched
  await compactFetch('https://api.openai.com/v1/responses', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-6.2-astra', input: longInput }),
  })
  assert.equal(seen.length, 1)
  assert.equal(countModelRuns(seen[0].body.input), 10)

  // Inside context for a provider NOT in compactProviders -> untouched by fetch interceptor
  const nonCompactCtx = {
    provider: 'claude-route',
    model: 'claude-sonnet',
    settings: { compactProviders: ['openai'], flattenAtSteps: 5, keepRecentSteps: 2 },
  }
  for await (const _ of runStreamInContext(nonCompactCtx, async function* () {
    await compactFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet', input: longInput }),
    })
    yield true
  })) {
    // drained
  }
  assert.equal(seen.length, 2)
  assert.equal(countModelRuns(seen[1].body.input), 10)
})

test('reactively compacts and retries when gateway returns session_turn_limit_exceeded below threshold', async () => {
  const urls = []
  let attempts = 0
  const compactFetch = createCompactFetch({
    baseFetch: async (url, init) => {
      urls.push(String(url))
      if (String(url).endsWith('/responses/compact')) {
        return Response.json({
          object: 'response.compaction',
          output: [{ type: 'compaction', id: 'cmp_forced', encrypted_content: 'gAAAAAB_forced' }],
        })
      }
      attempts += 1
      if (attempts === 1) {
        return new Response(
          JSON.stringify({ code: 'session_turn_limit_exceeded', message: '当前会话模型已回复 100 轮，达到上限。' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        )
      }
      const parsed = JSON.parse(init.body)
      assert.equal(parsed.input[0].type, 'compaction')
      return Response.json({ id: 'resp_recovered' })
    },
  })

  const ctx = {
    provider: 'openai',
    model: 'gpt-6.2-astra',
    settings: { compactProviders: ['openai'], flattenAtSteps: 90, keepRecentSteps: 2, retryOnLimitError: true },
  }
  let result
  for await (const chunk of runStreamInContext(ctx, async function* () {
    const res = await compactFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.2-astra', input: responsesInput(4) }),
    })
    yield await res.json()
  })) {
    result = chunk
  }
  assert.equal(result.id, 'resp_recovered')
  assert.deepEqual(urls, [
    'https://api.openai.com/v1/responses',
    'https://api.openai.com/v1/responses/compact',
    'https://api.openai.com/v1/responses',
  ])
})

test('falls back to sending original request when /responses/compact fails', async () => {
  const warnings = []
  const urls = []
  const compactFetch = createCompactFetch({
    logger: { info() {}, warn: (msg) => warnings.push(msg) },
    baseFetch: async (url) => {
      urls.push(String(url))
      if (String(url).endsWith('/responses/compact')) {
        return new Response('Bad Gateway', { status: 502 })
      }
      return Response.json({ id: 'resp_fallback' })
    },
  })

  const ctx = {
    provider: 'openai',
    model: 'gpt-6.2-astra',
    settings: { compactProviders: ['openai'], flattenAtSteps: 3, keepRecentSteps: 1, retryOnLimitError: true },
  }
  let result
  for await (const chunk of runStreamInContext(ctx, async function* () {
    const res = await compactFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.2-astra', input: responsesInput(4) }),
    })
    yield await res.json()
  })) {
    result = chunk
  }
  assert.equal(result.id, 'resp_fallback')
  assert.deepEqual(urls, ['https://api.openai.com/v1/responses/compact', 'https://api.openai.com/v1/responses'])
  assert.equal(warnings.length, 1)
})

test('records a failed compaction in the trace so a silent fallback is observable', async () => {
  const traces = []
  const compactFetch = createCompactFetch({
    logger: { info() {}, warn() {} },
    trace: (settings, ctx, plan, trigger) => traces.push({ trigger, plan }),
    baseFetch: async (url) => {
      if (String(url).endsWith('/responses/compact')) return new Response('Not Found', { status: 404 })
      return Response.json({ id: 'resp_fallback' })
    },
  })

  const ctx = {
    provider: 'openai',
    model: 'gpt-6.2-astra',
    settings: { compactProviders: ['openai'], flattenAtSteps: 3, keepRecentSteps: 1, retryOnLimitError: true },
  }
  for await (const chunk of runStreamInContext(ctx, async function* () {
    const res = await compactFetch('https://api.openai.com/v1/responses', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-6.2-astra', input: responsesInput(4) }),
    })
    yield await res.json()
  })) {
    assert.equal(chunk.id, 'resp_fallback', 'the original request is still sent')
  }

  assert.equal(traces.length, 1, 'exactly one record for the failed attempt')
  assert.equal(traces[0].trigger, 'compact-failed')
  assert.match(traces[0].plan.error, /404/)
  assert.equal(traces[0].plan.compactedItems, 0)
  assert.equal(traces[0].plan.totalRuns, 4, 'the plan that was attempted is recorded too')
})
