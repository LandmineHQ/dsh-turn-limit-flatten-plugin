import assert from 'node:assert/strict'
import test from 'node:test'

import { appliesToProvider, backoff, createUpstreamRecovery, isUpstreamFailure } from '../retry.js'

/** The failure the harness reported for 'upstream_error: Upstream request failed'. */
const upstreamError = { code: 'PI_AI_ERROR', message: 'upstream_error: Upstream request failed' }
/** The failure the harness reported for a stream cut mid-answer. */
const streamReadError = {
  code: 'PI_AI_ERROR',
  message: 'upstream_stream_read_error: Upstream response stream was interrupted',
}

const settings = {
  enabled: true,
  providers: ['chosen'],
  retryUpstreamErrors: true,
  upstreamRetries: 3,
  upstreamRetryDelayMs: 10,
  upstreamRetryMaxDelayMs: 40,
}

/** Build a recovery listener with a fake clock that records its delays. */
function recovery(overrides = {}) {
  const delays = []
  const lines = []
  const recover = createUpstreamRecovery({
    readSettings: () => ({ ...settings, ...overrides }),
    logger: { warn: (line) => lines.push(line) },
    wait: async (ms) => {
      delays.push(ms)
    },
    random: () => 0.5,
  })
  return { recover, delays, lines }
}

/** A payload shaped like the loop's agent/request-finish dispatch for a failed attempt. */
function payload(overrides = {}) {
  return {
    agent: { id: 'session-test' },
    turn: 1,
    step: 1,
    config: { provider: 'chosen' },
    reason: { kind: 'error', failure: upstreamError },
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    ...overrides,
  }
}

/** next() that records whether delegation happened and yields the terminal action. */
function delegating() {
  const calls = { count: 0 }
  const next = async () => {
    calls.count += 1
    return undefined
  }
  return { next, calls }
}

test('recognises both upstream messages the harness reports', () => {
  assert.equal(isUpstreamFailure(upstreamError), true)
  assert.equal(isUpstreamFailure(streamReadError), true, 'the interrupted-stream message is retryable too')
  assert.equal(isUpstreamFailure({ code: 'PI_AI_ERROR', message: 'pi-ai stream for model x ended pending' }), true)
  assert.equal(
    isUpstreamFailure({ code: 'PI_AI_ERROR', message: 'pi-ai deferred response for model x is not supported' }),
    false,
    'an unsupported feature is a defect, not a flake',
  )
  assert.equal(isUpstreamFailure({ code: 'PI_AI_ERROR', message: 'malformed tool arguments' }), false)
  assert.equal(isUpstreamFailure({ code: 'INVALID_REQUEST', message: 'bad request: unknown field' }), false)
  assert.equal(isUpstreamFailure(undefined), false)
})

test('retries an upstream failure for a selected provider', async () => {
  const { recover, delays } = recovery()
  const { next, calls } = delegating()
  assert.deepEqual(await recover(payload(), next), { kind: 'retry' })
  assert.equal(calls.count, 0, 'owning recovery skips the downstream decision')
  assert.equal(delays.length, 1, 'the retry waits one backoff first')
})

test('delegates for an unselected provider, a disabled row, and a request defect', async () => {
  for (const [label, overrides, current] of [
    ['unselected provider', {}, payload({ config: { provider: 'other' } })],
    ['disabled', { retryUpstreamErrors: false }, payload()],
    ['defect', {}, payload({ reason: { kind: 'error', failure: { code: 'PI_AI_ERROR', message: 'malformed tool arguments' } } })],
    ['no selection', { providers: [] }, payload()],
  ]) {
    const { recover } = recovery(overrides)
    const { next, calls } = delegating()
    assert.equal(await recover(current, next), undefined, label)
    assert.equal(calls.count, 1, `${label} delegates`)
  }
})

test('delegates a successful attempt instead of retrying it', async () => {
  for (const kind of ['stop', 'tool-calls', 'max-tokens']) {
    const { recover, delays } = recovery()
    const { next, calls } = delegating()
    assert.equal(await recover(payload({ reason: { kind } }), next), undefined, `${kind} delegates`)
    assert.equal(calls.count, 1, `${kind} delegates`)
    assert.equal(delays.length, 0, `${kind} neither waits nor retries`)
  }
})

test('retries an aborted attempt whose failure is a transient upstream error', async () => {
  const { recover, delays } = recovery()
  const { next, calls } = delegating()
  assert.deepEqual(await recover(payload({ reason: { kind: 'aborted', failure: streamReadError } }), next), { kind: 'retry' })
  assert.equal(calls.count, 0, 'owning recovery skips the downstream decision')
  assert.equal(delays.length, 1, 'the retry waits one backoff first')
})

test('honours the retry budget per step and resets for the next one', async () => {
  const { recover } = recovery({ upstreamRetries: 2 })
  const { next } = delegating()
  assert.deepEqual(await recover(payload(), next), { kind: 'retry' })
  assert.deepEqual(await recover(payload(), next), { kind: 'retry' })
  assert.equal(await recover(payload(), next), undefined, 'the third failure is terminal')
  assert.deepEqual(await recover(payload({ step: 2 }), next), { kind: 'retry' }, 'a new step gets a fresh budget')
})

test('stops when the turn is cancelled', async () => {
  const { recover, delays } = recovery()
  const aborted = { aborted: true, addEventListener() {}, removeEventListener() {} }
  const { next, calls } = delegating()
  assert.equal(await recover(payload({ signal: aborted }), next), undefined)
  assert.equal(calls.count, 1)
  assert.equal(delays.length, 0, 'no delay is spent on a cancelled turn')
})

test('backs off exponentially within the configured cap', () => {
  const first = backoff(settings, 0, () => 0.5)
  const second = backoff(settings, 1, () => 0.5)
  const capped = backoff(settings, 9, () => 0.5)
  assert.ok(first < second, 'each attempt waits longer')
  assert.ok(capped <= settings.upstreamRetryMaxDelayMs, 'the cap holds')
})

test('selection is provider-based, not provider-named', () => {
  assert.equal(appliesToProvider({ providers: ['chosen'] }, 'chosen'), true)
  assert.equal(appliesToProvider({ providers: ['chosen'] }, 'other'), false)
  assert.equal(appliesToProvider({ providers: ['*'] }, 'anything'), true)
  assert.equal(appliesToProvider({ providers: [] }, 'chosen'), false)
})
