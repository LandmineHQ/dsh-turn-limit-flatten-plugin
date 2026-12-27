/**
 * Turn-limit mitigation for provider gateways that cap the number of model turns
 * in one conversation.
 *
 * Per-provider strategy:
 * - Providers listed in `compactProviders` (enabled via the "Remote compact"
 *   checkbox on each provider card) use wire-level `POST .../responses/compact`
 *   via targeted `globalThis.fetch` interception (scoped with
 *   `AsyncLocalStorage` from `llm/stream`), preserving opaque encrypted
 *   reasoning and compaction items natively.
 * - All other selected providers use encrypted-safe flattening (`flatten.js`):
 *   encrypted/redacted reasoning blocks are stripped from the archive, the fold
 *   boundary aligns to real `user` turns, and uninterrupted long tool-call
 *   chains with encrypted reasoning automatically fall back to a full archive
 *   reset (`keptSteps = 0`).
 */
import { appendFile } from 'node:fs/promises'

import z from '@deepseek-ai/schemastery'

import { createCompactFetch, usesRemoteCompact } from './compact.js'
import { APPLIED, streamWithCompactFallback, streamWithFlatten } from './stream.js'
import { appliesToProvider, createUpstreamRecovery } from './retry.js'

/** Defaults for fields a hand-written patch may omit. */
const DEFAULTS = {
  enabled: true,
  providers: [],
  compactProviders: [],
  flattenAtSteps: 90,
  keepRecentSteps: 12,
  retryOnLimitError: true,
  retryUpstreamErrors: true,
  upstreamRetries: 3,
  upstreamRetryDelayMs: 1000,
  upstreamRetryMaxDelayMs: 8000,
  keepReasoning: true,
  maxTextChars: 0,
  maxToolChars: 0,
  maxFlatChars: 0,
  tracePath: '',
}

/**
 * The row's configuration.
 *
 * Every field is `volatile()`: only live fields are projected into the Plugins
 * page's settings card, and only live fields can be edited there without
 * remounting the row. The card in `client.js` writes `providers` and
 * `compactProviders` through the same form, so a non-live field would leave the
 * user with nothing to edit.
 */
export const Config = z.object({
  enabled: z
    .boolean()
    .default(true)
    .description('Compact or fold older turns when a conversation grows past the limit.')
    .volatile(),
  providers: z
    .array(z.string())
    .default([])
    .description(
      'Provider ids the user selects for this capability; `*` selects every provider. Empty keeps the plugin inactive.',
    )
    .volatile(),
  compactProviders: z
    .array(z.string())
    .default([])
    .description(
      'Subset of selected providers that use remote OpenAI /responses/compact via fetch interception; `*` enables remote compact for every selected provider.',
    )
    .volatile(),
  flattenAtSteps: z
    .number()
    .default(90)
    .description('First compact/fold threshold; between boundaries the tail stays below this value.')
    .volatile(),
  keepRecentSteps: z
    .number()
    .default(12)
    .description('Desired recent model-output runs kept native; clamped below the threshold. Tool/replay safety may keep fewer or more.')
    .volatile(),
  retryOnLimitError: z
    .boolean()
    .default(true)
    .description('When a turn-limit error arrives anyway, compact/fold deeper and retry the request instead of failing the turn.')
    .volatile(),
  retryUpstreamErrors: z
    .boolean()
    .default(true)
    .description(
      'Retry a selected provider once the harness reports a transient upstream failure (PI_AI_ERROR), instead of ending the turn.',
    )
    .volatile(),
  upstreamRetries: z
    .number()
    .default(3)
    .description('Extra attempts for a transient upstream failure; 0 disables retrying.')
    .volatile(),
  upstreamRetryDelayMs: z
    .number()
    .default(1000)
    .description('First backoff delay before retrying an upstream failure; later attempts double it.')
    .volatile(),
  upstreamRetryMaxDelayMs: z
    .number()
    .default(8000)
    .description('Upper bound for one upstream retry delay.')
    .volatile(),
  keepReasoning: z
    .boolean()
    .default(true)
    .description('Flatten mode: keep plaintext reasoning text inside the fold (encrypted reasoning is always stripped safely).')
    .volatile(),
  maxTextChars: z
    .number()
    .default(0)
    .description('Flatten mode: characters kept per folded text block; 0 keeps every character.')
    .volatile(),
  maxToolChars: z
    .number()
    .default(0)
    .description('Flatten mode: characters kept per folded tool result; 0 keeps every character.')
    .volatile(),
  maxFlatChars: z
    .number()
    .default(0)
    .description('Flatten mode: total character budget across all archived user-message blocks; 0 keeps everything.')
    .volatile(),
  tracePath: z
    .string()
    .default('')
    .description('Optional file that receives one JSON line per compacted/folded request.')
    .volatile(),
})

/** Names of the live fields, in read order. */
const FIELDS = Object.keys(DEFAULTS)

/**
 * Read one configured value, whether the row resolved to a live field or to a
 * plain value (a hand-written patch, or a test double).
 * @param value - the field's current representation.
 * @param fallback - the value to use when the field is absent.
 * @returns the configured value.
 */
function liveValue(value, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value.get === 'function') {
    const current = value.get()
    return current === undefined || current === null ? fallback : current
  }
  return value
}

/**
 * Snapshot the row's live config for one request.
 * @param config - the row's configuration object.
 * @returns every setting, with defaults for absent fields.
 */
function readSettings(config) {
  const settings = {}
  for (const field of FIELDS) settings[field] = liveValue(config?.[field], DEFAULTS[field])
  return settings
}

/** The `llm` service carries the adapter registry and the stream waterfall. */
export const inject = ['llm']

/** Route the settings card reads the selectable provider routes from. */
const PROVIDERS_ROUTE = '/api/dsh-turn-limit-flatten/providers'

/**
 * Install the `llm/stream` listener, the targeted `fetch` interceptor for
 * remote-compact providers, and the provider directory the settings card reads.
 * @param ctx - the plugin's Host context.
 * @param config - the row's validated configuration.
 */
export function apply(ctx, config) {
  let announcedIdle = false
  const host = {
    logger: ctx.logger,
    llm: ctx.llm,
    trace: (settings, options, plan, trigger) => trace(ctx, settings, options, plan, trigger),
  }

  ctx.effect(() => {
    if (typeof globalThis.fetch !== 'function') return () => {}
    const originalFetch = globalThis.fetch
    const wrappedFetch = createCompactFetch({
      baseFetch: originalFetch,
      logger: ctx.logger,
      trace: (settings, reqCtx, plan, trigger) => traceCompact(ctx, settings, reqCtx, plan, trigger),
    })
    globalThis.fetch = wrappedFetch
    return () => {
      if (globalThis.fetch === wrappedFetch) globalThis.fetch = originalFetch
    }
  }, 'turn-limit-flatten: responses compact fetch interceptor')

  ctx.on(
    'llm/stream',
    (options, next) => {
      if (options === null || typeof options !== 'object') return next()
      if (options[APPLIED] === true) return next()
      const settings = readSettings(config)
      if (!settings.enabled) return next()
      if (!appliesToProvider(settings, options.provider)) {
        if (!announcedIdle) {
          announcedIdle = true
          const selected = Array.isArray(settings.providers) ? settings.providers.filter((p) => typeof p === 'string' && p.length > 0) : []
          ctx.logger.info(
            selected.length === 0
              ? 'turn-limit-flatten: no provider selected (set `providers` to provider ids, or ["*"] for all); the plugin stays inactive'
              : `turn-limit-flatten: provider "${options.provider}" is not in the selected list; the plugin stays inactive for it`,
          )
        }
        return next()
      }
      if (usesRemoteCompact(settings, options.provider)) {
        return streamWithCompactFallback(
          host,
          settings,
          options,
          {
            provider: options.provider,
            model: options.model,
            sessionId: options.sessionId,
            settings,
          },
          next,
        )
      }
      return streamWithFlatten(host, settings, options, next)
    },
    { global: true },
  )
  // Transient upstream failures are recovered here, not inside the stream: the loop
  // dispatches `agent/request-finish` after every attempt and, on `{ kind: 'retry' }`,
  // restarts the step with a fresh attempt — the only retry that cannot collide with
  // the failed attempt's block indices.
  const recoverUpstream = createUpstreamRecovery({
    readSettings: () => readSettings(config),
    logger: ctx.logger,
  })
  ctx.on('agent/request-finish', (payload, next) => recoverUpstream(payload, next))
  ctx.inject(['connection'], (scope) => {
    scope.effect(
      () =>
        scope.connection.fetch.register({
          path: PROVIDERS_ROUTE,
          methods: ['GET'],
          // Required by ConnectionFetchRoute even for a body-less GET.
          requestBody: 'buffered',
          fetch: async () => {
            const providers = ctx.llm.listProviders().map((provider) => ({ id: provider.id, name: provider.name }))
            return Response.json({ providers })
          },
        }),
      'turn-limit-flatten: providers route',
    )
  })
}

/** Count the metrics a gateway may use as "model turns" for one transcript. */
function measure(messages) {
  let assistantMessages = 0
  let toolCalls = 0
  let toolResults = 0
  let userMessages = 0
  let modelSegments = 0
  let previousWasModel = false
  for (const message of messages) {
    const modelSide = message?.role === 'assistant'
    if (modelSide && previousWasModel === false) modelSegments += 1
    previousWasModel = modelSide
    if (modelSide) {
      assistantMessages += 1
      for (const block of message.content ?? []) if (block?.type === 'tool-call') toolCalls += 1
    } else if (message?.role === 'tool') toolResults += 1
    else if (message?.role === 'user') userMessages += 1
  }
  return { assistantMessages, toolCalls, toolResults, userMessages, modelSegments }
}

/** Append one fold record to the optional trace file. */
function trace(ctx, settings, options, plan, trigger) {
  const target = typeof settings.tracePath === 'string' ? settings.tracePath : ''
  if (target.length === 0) return
  const record = {
    at: new Date().toISOString(),
    provider: options.provider,
    model: options.model,
    session: typeof options.sessionId === 'string' ? options.sessionId : undefined,
    trigger,
    foldedMessages: plan.foldedMessages,
    totalSteps: plan.totalSteps,
    keptSteps: plan.keptSteps,
    flatChars: plan.flatChars,
    boundaryReason: plan.boundaryReason,
    continuationAdded: plan.continuationAdded,
    omittedImages: plan.omittedImages,
    warnings: plan.warnings,
    sent: measure(plan.messages),
    before: measure(options.messages ?? []),
  }
  appendFile(target, `${JSON.stringify(record)}\n`).catch((error) => {
    ctx.logger.warn(`turn-limit-flatten: cannot write ${target}: ${error.message}`)
  })
}

/** Append one wire-level compact record to the optional trace file. */
function traceCompact(ctx, settings, reqCtx, plan, trigger) {
  const target = typeof settings.tracePath === 'string' ? settings.tracePath : ''
  if (target.length === 0) return
  const record = {
    at: new Date().toISOString(),
    provider: reqCtx.provider,
    model: reqCtx.model,
    session: typeof reqCtx.sessionId === 'string' ? reqCtx.sessionId : undefined,
    trigger,
    totalRuns: plan.totalRuns,
    compactedRuns: plan.compactedRuns,
    keptRuns: plan.keptRuns,
    prefixItems: plan.prefix.length,
    compactedItems: plan.compactedItems,
    tailItems: plan.tail.length,
    cacheHit: plan.cacheHit,
    // Present only for a failed attempt, which otherwise leaves no trace at all.
    ...(typeof plan.error === 'string' ? { error: plan.error } : {}),
  }
  appendFile(target, `${JSON.stringify(record)}\n`).catch((error) => {
    ctx.logger.warn(`turn-limit-flatten: cannot write ${target}: ${error.message}`)
  })
}
