/**
 * Upstream-failure recovery.
 *
 * The harness classifies a pi-ai stream failure as `PI_AI_ERROR` — "upstream_error:
 * Upstream request failed", "upstream_stream_read_error: Upstream response stream
 * was interrupted" — and that code is outside the retryable set its own retry
 * plugin covers (`TRANSPORT`, `SERVER`, `TIMEOUT`, `RATE_LIMIT`, `EMPTY_RESPONSE`),
 * so one flaky response ends the turn.
 *
 * Recovery belongs on `agent/request-finish`, not on the stream: the agent loop
 * dispatches it after every finished attempt — the failed ones carry
 * `reason.kind` `error` or `aborted` with the failure at `reason.failure` — and
 * the loop re-runs the step with a **fresh attempt** when a listener returns
 * `{ kind: 'retry' }` — fresh block indices and a fresh assistant accumulator.
 * Replaying inside `llm/stream` instead would reuse the attempt's block indices,
 * and the assembler ignores deltas for an index it already closed, so a replayed
 * answer could be silently dropped or folded into the previous block.
 *
 * This module stays free of Harness imports so the decision can be tested with a
 * fake clock and a fake next().
 */

/**
 * Fragments that identify a flaky upstream rather than a defect in the request.
 */
const UPSTREAM_MARKERS = [
  /upstream_error/i,
  /upstream_stream_read_error/i,
  /upstream request failed/i,
  /stream was interrupted/i,
  /bad gateway/i,
  /service unavailable/i,
  /gateway time-?out/i,
  /temporarily unavailable/i,
  /connection reset/i,
  /socket hang ?up/i,
  /econnreset/i,
  /premature close/i,
]

/**
 * Fragments that mark a deterministic defect the request would repeat verbatim.
 */
const DEFECT_MARKERS = [
  /malformed/i,
  /invalid[_ ]argument/i,
  /unsupported/i,
  /not supported/i,
  /tool arguments/i,
  /schema/i,
]

/**
 * Whether the failure is a transient upstream error worth another attempt.
 *
 * `PI_AI_ERROR` is the pi-ai catch-all, so it is accepted unless the message names
 * a request defect; any other code must also carry an upstream marker.
 *
 * @param failure - the `LlmFailure` the loop reported.
 * @returns true when the failure looks transient.
 */
export function isUpstreamFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  const code = typeof failure.code === 'string' ? failure.code : ''
  if (DEFECT_MARKERS.some((marker) => marker.test(message))) return false
  if (code === 'PI_AI_ERROR') return true
  if (!UPSTREAM_MARKERS.some((marker) => marker.test(message))) return false
  return code === '' || code === 'SERVER' || code === 'TRANSPORT'
}

/**
 * Decide whether a provider belongs to the user's selection.
 *
 * The capability carries no provider knowledge: an empty selection keeps the
 * plugin inactive, `*` selects every provider.
 *
 * @param settings - resolved configuration.
 * @param provider - the provider id of the request or failure.
 * @returns true when the provider is selected.
 */
export function appliesToProvider(settings, provider) {
  const providers = Array.isArray(settings.providers)
    ? settings.providers.filter((entry) => typeof entry === 'string' && entry.length > 0)
    : []
  if (providers.length === 0) return false
  if (providers.includes('*')) return true
  return providers.includes(provider)
}

/**
 * Exponential backoff for one attempt, capped and lightly jittered.
 * @param settings - resolved configuration.
 * @param attempt - zero-based attempt index.
 * @param random - random source, injected for tests.
 * @returns the delay in milliseconds.
 */
export function backoff(settings, attempt, random = Math.random) {
  const base = Math.max(0, Math.trunc(settings.upstreamRetryDelayMs ?? 1000))
  const cap = Math.max(base, Math.trunc(settings.upstreamRetryMaxDelayMs ?? 8000))
  const scaled = Math.min(cap, base * 2 ** attempt)
  return Math.trunc(scaled * (0.85 + random() * 0.3))
}

/**
 * Wait for one delay, ending early when the caller cancels.
 * @param ms - delay in milliseconds; zero or less resolves immediately.
 * @param signal - the turn's abort signal.
 * @returns a promise resolved after the delay or on cancellation.
 */
export function wait(ms, signal) {
  if (!(ms > 0)) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      if (typeof signal?.removeEventListener === 'function') signal.removeEventListener('abort', done)
      resolve()
    }
    if (typeof signal?.addEventListener === 'function') signal.addEventListener('abort', done, { once: true })
  })
}

/**
 * Build the `agent/request-finish` listener.
 *
 * Only a failed attempt (`reason.kind` `error` or `aborted`) is considered; every
 * other finish reason delegates to the next listener. Each (session, turn, step)
 * gets its own budget, so one flaky step cannot starve later ones; the budget map
 * is capped to keep a long-lived process bounded.
 *
 * @param options - collaborators.
 * @param options.readSettings - returns the row's live settings for this attempt.
 * @param options.logger - Host logger for the retry line.
 * @param options.wait - delay implementation, injected for tests.
 * @param options.random - random source, injected for tests.
 * @param options.maxKeys - how many (session, turn, step) budgets to remember.
 * @returns the async listener body: `{ kind: 'retry' }` owns recovery, `undefined`
 *   delegates to the next listener.
 */
export function createUpstreamRecovery(options) {
  const { readSettings, logger } = options
  const delay = typeof options.wait === 'function' ? options.wait : wait
  const random = typeof options.random === 'function' ? options.random : Math.random
  const maxKeys = Number.isFinite(options.maxKeys) ? options.maxKeys : 256
  const budgets = new Map()

  /** Read one budget and record one more attempt. */
  function take(key, retries) {
    const used = budgets.get(key) ?? 0
    if (used >= retries) return undefined
    budgets.set(key, used + 1)
    if (budgets.size > maxKeys) {
      const oldest = budgets.keys().next().value
      budgets.delete(oldest)
    }
    return { attempt: used + 1, used }
  }

  return async function recover(payload, next) {
    try {
      const settings = readSettings()
      if (settings.enabled === false || settings.retryUpstreamErrors === false) return next()
      const reason = payload?.reason
      if (reason?.kind !== 'error' && reason?.kind !== 'aborted') return next()
      const provider = payload?.config?.provider
      if (!appliesToProvider(settings, provider)) return next()
      if (payload?.signal?.aborted) return next()
      const failure = reason.failure
      if (!isUpstreamFailure(failure)) return next()

      const key = `${payload?.agent?.id ?? 'unknown'}:${payload?.turn}:${payload?.step}`
      const retries = Math.max(0, Math.trunc(settings.upstreamRetries ?? 3))
      const slot = take(key, retries)
      if (slot === undefined) {
        logger.warn(
          `turn-limit-flatten: ${provider} upstream failure persisted after ${retries} ` +
            `retries; letting the turn fail (${failure.code}: ${String(failure.message ?? '').slice(0, 120)})`,
        )
        return next()
      }

      const delayMs = backoff(settings, slot.used, random)
      logger.warn(
        `turn-limit-flatten: ${provider} upstream failure (${failure.code}: ` +
          `${String(failure.message ?? '').slice(0, 120)}); retry ${slot.attempt}/${retries} in ${delayMs}ms`,
      )
      await delay(delayMs, payload.signal)
      if (payload.signal?.aborted) return next()
      return { kind: 'retry' }
    } catch (error) {
      logger.warn(`turn-limit-flatten: upstream recovery failed: ${error?.message ?? error}`)
      return next()
    }
  }
}
