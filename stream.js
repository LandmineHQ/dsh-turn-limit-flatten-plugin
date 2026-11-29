/**
 * The streaming half of the turn-limit plugin: decide whether one request is
 * folded, and cover the two transient failures the harness would otherwise turn
 * into an aborted turn.
 *
 * Kept free of Harness imports so the interception logic can be exercised with a
 * fake `llm` service, the way `node:test` does below in `test/stream.test.mjs`.
 */
import { isTurnLimitFailure, planFlatten } from './flatten.js'

/**
 * Marks a request this plugin already rewrote, so the re-entrant
 * `llm.stream()` call behind the waterfall does not fold it a second time.
 */
export const APPLIED = Symbol.for('dsh.turn-limit-flatten.applied')

/** Chunks that carry model-visible content, after which a retry cannot be clean. */
const VISIBLE_CHUNKS = new Set(['block-start', 'block-end', 'text-delta', 'reasoning-delta', 'tool-call-delta'])

/**
 * Fragments that identify a flaky upstream rather than a defect in the request.
 *
 * The harness retries `TRANSPORT`, `SERVER`, `TIMEOUT`, `RATE_LIMIT` and
 * `EMPTY_RESPONSE` itself, but a pi-ai stream failure arrives as `PI_AI_ERROR`
 * carrying the gateway text below, and that code ends the turn.
 */
const UPSTREAM_MARKERS = [
  /upstream_error/i,
  /upstream request failed/i,
  /bad gateway/i,
  /service unavailable/i,
  /gateway time-?out/i,
  /temporarily unavailable/i,
]

/**
 * Whether the terminal failure is a transient upstream error worth retrying.
 * @param failure - the `LlmFailure` carried by an `error` finish reason.
 * @returns true when the failure names a flaky upstream.
 */
export function isUpstreamFailure(failure) {
  if (failure === null || typeof failure !== 'object') return false
  const message = typeof failure.message === 'string' ? failure.message : ''
  if (!UPSTREAM_MARKERS.some((marker) => marker.test(message))) return false
  // A provider-side 5xx is already retried by the harness; only the pi-ai code it
  // leaves unretried, or an unclassified transport-shaped message, is ours.
  const code = typeof failure.code === 'string' ? failure.code : ''
  return code === '' || code === 'PI_AI_ERROR' || code === 'SERVER' || code === 'TRANSPORT'
}

/**
 * Decide whether this request belongs to a provider the user selected.
 *
 * The capability carries no provider knowledge: an empty selection means the
 * plugin stays inactive, `*` selects every provider, and any other entry must
 * equal `options.provider`.
 *
 * @param settings - resolved configuration.
 * @param options - the request observed at the waterfall.
 * @returns true when the request is eligible.
 */
export function appliesTo(settings, options) {
  const providers = Array.isArray(settings.providers)
    ? settings.providers.filter((entry) => typeof entry === 'string' && entry.length > 0)
    : []
  if (providers.length === 0) return false
  if (providers.includes('*')) return true
  return providers.includes(options.provider)
}

/**
 * Wait between attempts, ending early when the caller cancels.
 * @param ms - delay in milliseconds; zero resolves immediately.
 * @param signal - caller cancellation.
 * @returns a promise resolved after the delay or on cancellation.
 */
function wait(ms, signal) {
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
 * Exponential backoff for one upstream attempt, capped and lightly jittered.
 * @param settings - resolved configuration.
 * @param attempt - zero-based attempt index.
 * @returns the delay in milliseconds.
 */
function backoff(settings, attempt) {
  const base = Math.max(0, Math.trunc(settings.upstreamRetryDelayMs ?? 1000))
  const cap = Math.max(base, Math.trunc(settings.upstreamRetryMaxDelayMs ?? 8000))
  const scaled = Math.min(cap, base * 2 ** attempt)
  return Math.trunc(scaled * (0.85 + Math.random() * 0.3))
}

/** Re-issue the request through the service, marked so this plugin skips it. */
function reissue(ctx, options, messages) {
  const { messages: _discarded, ...rest } = options
  return ctx.llm.stream({ ...rest, messages, [APPLIED]: true })
}

/**
 * Stream one request, applying three interventions that all preserve the caller's
 * contract:
 *
 * 1. fold the transcript at the configured boundary;
 * 2. when the gateway reports its per-conversation turn cap before any visible
 *    output, fold deeper and retry inside the step;
 * 3. when a selected provider fails with a transient upstream error before any
 *    visible output, retry the same request with exponential backoff instead of
 *    letting the harness end the turn.
 *
 * @param ctx - a context with `logger` and the `llm` service.
 * @param settings - resolved configuration.
 * @param options - the request observed at the waterfall.
 * @param next - continues to the adapter chain.
 * @returns the chunks to expose to the caller.
 */
export function streamWithFlatten(ctx, settings, options, next) {
  const flattenOptions =
    typeof ctx.llm?.fileRequestText === 'function'
      ? { fileRequestText: ctx.llm.fileRequestText.bind(ctx.llm) }
      : {}

  return (async function* run() {
    const proactive = planFlatten(settings, options.messages, flattenOptions)
    if (proactive !== null) {
      report(ctx, settings, options, proactive, 'threshold')
      yield* reissue(ctx, options, proactive.messages)
      return
    }

    let source = next()
    let upstreamTries = 0
    let limitTries = 0

    while (true) {
      let finish
      let visible = false
      for await (const chunk of source) {
        if (chunk?.type === 'finish') {
          finish = chunk
          continue
        }
        if (VISIBLE_CHUNKS.has(chunk?.type)) visible = true
        yield chunk
      }
      if (finish === undefined) return

      const reason = finish.reason
      if (reason?.kind !== 'error') {
        yield finish
        return
      }

      // 1. Turn-limit recovery: fold deeper, then retry the step once.
      if (settings.retryOnLimitError !== false && isTurnLimitFailure(reason.failure)) {
        const forced = visible ? null : planFlatten(settings, options.messages, { ...flattenOptions, force: true })
        if (forced === null || limitTries >= 1) {
          ctx.logger.warn(
            `turn-limit-flatten: ${options.provider} reported its turn limit; ` +
              (visible ? 'visible output was already delivered' : 'the transcript could not be folded further'),
          )
          yield finish
          return
        }
        limitTries += 1
        report(ctx, settings, options, forced, 'turn-limit error')
        yield* reissue(ctx, options, forced.messages)
        return
      }

      // 2. Transient upstream failure: same request, backed off, bounded.
      const retries = Math.max(0, Math.trunc(settings.upstreamRetries ?? 3))
      if (
        settings.retryUpstreamErrors !== false &&
        !visible &&
        upstreamTries < retries &&
        isUpstreamFailure(reason.failure)
      ) {
        const delay = backoff(settings, upstreamTries)
        upstreamTries += 1
        const detail = typeof reason.failure.message === 'string' ? reason.failure.message.slice(0, 120) : ''
        ctx.logger.warn(
          `turn-limit-flatten: ${options.provider}/${options.model} upstream failure ` +
            `(${reason.failure.code}: ${detail}); retry ${upstreamTries}/${retries} in ${delay}ms`,
        )
        if (typeof ctx.trace === 'function') ctx.trace(settings, options, undefined, `upstream retry ${upstreamTries}`)
        await wait(delay, options.signal)
        if (options.signal?.aborted) {
          yield finish
          return
        }
        source = reissue(ctx, options, options.messages)
        continue
      }

      yield finish
      return
    }
  })()
}

/** Log one fold, and let the host append it to the optional trace file. */
function report(ctx, settings, options, plan, trigger) {
  ctx.logger.info(
    `turn-limit-flatten: ${options.provider}/${options.model} ${trigger}: folded ${plan.foldedMessages} messages ` +
      `(${plan.totalSteps - plan.keptSteps} steps) into ${plan.flatChars} chars, kept ${plan.keptSteps} steps`,
  )
  if (typeof ctx.trace === 'function') ctx.trace(settings, options, plan, trigger)
}
