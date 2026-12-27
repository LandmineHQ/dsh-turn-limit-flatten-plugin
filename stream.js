/**
 * The streaming half of the turn-limit plugin: fold the transcript at the
 * configured boundary, and recover the gateway's per-conversation turn cap.
 *
 * Transient upstream failures are NOT handled here: the agent loop gives every
 * `agent/request-finish` listener the chance to restart the step with a fresh
 * attempt, which is the only way to retry after content has streamed without
 * reusing the failed attempt's block indices. See `retry.js`.
 *
 * Kept free of Harness imports so the interception logic can be exercised with a
 * fake `llm` service, the way `node:test` does below in `test/stream.test.mjs`.
 */
import { runStreamInContext } from './compact.js'
import { isTurnLimitFailure, planFlatten } from './flatten.js'

/**
 * Marks a request this plugin already rewrote, so the re-entrant
 * `llm.stream()` call behind the waterfall does not fold it a second time.
 */
export const APPLIED = Symbol.for('dsh.turn-limit-flatten.applied')

/** Chunks that carry model-visible content, after which a retry cannot be clean. */
export const VISIBLE_CHUNKS = new Set(['block-start', 'block-end', 'text-delta', 'reasoning-delta', 'tool-call-delta'])

/** Re-issue the request through the service, marked so this plugin skips it. */
function reissue(ctx, options, messages) {
  const { messages: _discarded, ...rest } = options
  return ctx.llm.stream({ ...rest, messages, [APPLIED]: true })
}

/**
 * The fold options for one host, resolving archived file handles when the service
 * exposes them.
 * @param ctx - a context with the `llm` service.
 * @returns options for `planFlatten`.
 */
export function flattenOptionsFor(ctx) {
  const helpers = {
    onWarning: (message) => ctx.logger.warn(`turn-limit-flatten: ${message}`),
  }
  if (typeof ctx.llm?.fileRequestText === 'function') helpers.fileRequestText = ctx.llm.fileRequestText.bind(ctx.llm)
  return helpers
}

/** Budget caps must not silently delete the input native compaction will replace. */
function flattenSettingsFor(settings, options) {
  return options.purpose === 'compaction'
    ? { ...settings, maxTextChars: 0, maxToolChars: 0, maxFlatChars: 0 }
    : settings
}

/**
 * Fold a request as deep as the settings allow and re-issue it. Callers use this
 * after an attempt they already dispatched came back rejected for the turn cap.
 *
 * @param ctx - a context with `logger`, `trace` and the `llm` service.
 * @param settings - resolved configuration.
 * @param options - the request to fold.
 * @param flattenOptions - `fileRequestText`, when available.
 * @param trigger - how the fold is reported.
 * @returns true when a folded retry was issued; false when nothing is left to fold.
 */
export async function* retryFolded(ctx, settings, options, flattenOptions, trigger) {
  const plan = planFlatten(flattenSettingsFor(settings, options), options.messages, { ...flattenOptions, force: true })
  if (plan === null) return false
  report(ctx, settings, options, plan, trigger)
  yield* reissue(ctx, options, plan.messages)
  return true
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
  const flattenOptions = flattenOptionsFor(ctx)

  return (async function* run() {
    const proactive = planFlatten(flattenSettingsFor(settings, options), options.messages, flattenOptions)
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

      if (visible || limitTries >= 1) {
        ctx.logger.warn(
          `turn-limit-flatten: ${options.provider} reported its turn limit; ` +
            (visible ? 'visible output was already delivered' : 'the transcript could not be folded further'),
        )
        yield finish
        return
      }
      limitTries += 1
      if (yield* retryFolded(ctx, settings, options, flattenOptions, 'turn-limit error')) return
      ctx.logger.warn(`turn-limit-flatten: ${options.provider} reported its turn limit; the transcript could not be folded further`)
      yield finish
      return
    }
  })()
}

/** Log one fold, and let the host append it to the optional trace file. */
function report(ctx, settings, options, plan, trigger) {
  ctx.logger.info(
    `turn-limit-flatten: ${options.provider}/${options.model} ${trigger}: folded ${plan.foldedMessages} messages ` +
      `(${plan.totalSteps - plan.keptSteps} steps) into ${plan.flatChars} chars, kept ${plan.keptSteps} steps; ` +
      `boundary=${plan.boundaryReason}, continuation=${plan.continuationAdded}, omittedImages=${plan.omittedImages}`,
  )
  for (const warning of plan.warnings ?? []) ctx.logger.warn(`turn-limit-flatten: ${warning}`)
  if (typeof ctx.trace === 'function') ctx.trace(settings, options, plan, trigger)
}

/**
 * Run the wire-compaction path for one compact provider, and fold the request when
 * the gateway still reports its turn cap.
 *
 * The fallback is what keeps a compact provider protected. Compaction is a
 * best-effort rewrite of the outgoing body: a gateway that does not serve
 * `/responses/compact`, or that rejects the payload, keeps the original request.
 * Because the fold path is bypassed for compact providers, a failed compaction
 * would otherwise leave the conversation exactly as unprotected as it was before
 * the plugin was installed.
 *
 * @param ctx - a context with `logger`, `trace` and the `llm` service.
 * @param settings - resolved configuration.
 * @param options - the request observed at the waterfall.
 * @param context - the `llm/stream` metadata the fetch interceptor reads.
 * @param next - continues to the adapter chain.
 * @returns the chunks to expose to the caller.
 */
export async function* streamWithCompactFallback(ctx, settings, options, context, next) {
  let finish
  let visible = false
  for await (const chunk of runStreamInContext(context, next)) {
    if (chunk?.type === 'finish') {
      finish = chunk
      continue
    }
    if (VISIBLE_CHUNKS.has(chunk?.type)) visible = true
    yield chunk
  }
  if (finish === undefined) return

  const reason = finish.reason
  if (visible || settings.retryOnLimitError === false || reason?.kind !== 'error' || !isTurnLimitFailure(reason.failure)) {
    yield finish
    return
  }

  ctx.logger.warn(
    `turn-limit-flatten: ${options.provider} still reports its turn limit after wire compaction; folding the request instead`,
  )
  if (yield* retryFolded(ctx, settings, options, flattenOptionsFor(ctx), 'compact fallback')) return
  ctx.logger.warn(`turn-limit-flatten: ${options.provider} reported its turn limit; the transcript could not be folded further`)
  yield finish
}
