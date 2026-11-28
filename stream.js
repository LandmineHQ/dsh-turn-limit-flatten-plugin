/**
 * The streaming half of the turn-limit plugin: decide whether one request is
 * folded, and cover the case where the gateway rejects it anyway.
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
 * Stream one request, folding the transcript when it is long enough, or folding
 * and retrying when the provider rejected it for its turn limit.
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
      yield* retry(ctx, options, proactive)
      return
    }
    if (!settings.retryOnLimitError) {
      yield* next()
      return
    }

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
    if (reason?.kind !== 'error' || !isTurnLimitFailure(reason.failure)) {
      yield finish
      return
    }

    const forced = visible ? null : planFlatten(settings, options.messages, { ...flattenOptions, force: true })
    if (forced === null) {
      const reasonText = visible
        ? 'the limit error arrived after visible output; retry was skipped'
        : 'the transcript could not be folded'
      ctx.logger.warn(`turn-limit-flatten: ${options.provider} reported its turn limit, but ${reasonText}`)
      yield finish
      return
    }
    report(ctx, settings, options, forced, 'turn-limit error')
    yield* retry(ctx, options, forced)
  })()
}

/** Re-issue the call with the folded messages, marked so the waterfall skips it. */
function retry(ctx, options, plan) {
  const { messages: _discarded, ...rest } = options
  return ctx.llm.stream({ ...rest, messages: plan.messages, [APPLIED]: true })
}

/** Log one fold, and let the host append it to the optional trace file. */
function report(ctx, settings, options, plan, trigger) {
  ctx.logger.info(
    `turn-limit-flatten: ${options.provider}/${options.model} ${trigger}: folded ${plan.foldedMessages} messages ` +
      `(${plan.totalSteps - plan.keptSteps} steps) into ${plan.flatChars} chars, kept ${plan.keptSteps} steps`,
  )
  if (typeof ctx.trace === 'function') ctx.trace(settings, options, plan, trigger)
}
