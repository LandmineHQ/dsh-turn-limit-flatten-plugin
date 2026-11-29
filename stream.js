/**
 * The streaming half of the turn-limit plugin: fold the transcript at the
 * configured boundary, and recover the gateway's per-conversation turn cap.
 *
 * Transient upstream failures are NOT handled here: the agent loop gives every
 * `agent/request-error` listener the chance to restart the step with a fresh
 * attempt, which is the only way to retry after content has streamed without
 * reusing the failed attempt's block indices. See `retry.js`.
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

/** Re-issue the request through the service, marked so this plugin skips it. */
function reissue(ctx, options, messages) {
  const { messages: _discarded, ...rest } = options
  return ctx.llm.stream({ ...rest, messages, [APPLIED]: true })
}

/**
 * Stream one request, folding the transcript when it is long enough and covering
 * the turn cap when the gateway reports it anyway.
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

    let limitTries = 0
    while (true) {
      let finish
      let visible = false
      for await (const chunk of next()) {
        if (chunk?.type === 'finish') {
          finish = chunk
          continue
        }
        if (VISIBLE_CHUNKS.has(chunk?.type)) visible = true
        yield chunk
      }
      if (finish === undefined) return

      const reason = finish.reason
      if (reason?.kind !== 'error' || settings.retryOnLimitError === false || !isTurnLimitFailure(reason.failure)) {
        yield finish
        return
      }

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
