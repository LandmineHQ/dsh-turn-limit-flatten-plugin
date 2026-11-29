/**
 * Turn-limit flattening for provider gateways that cap the number of model turns
 * in one conversation.
 *
 * Reference behaviour (measured on one such gateway, 2026-11-28): its request of
 * step 101 was answered with HTTP 400 `session_turn_limit_exceeded` and ended the
 * turn. Its counter is derived from the request payload — one count per assistant
 * turn, including turns whose only output was tool calls — so rewriting older
 * turns into user-role text makes the same conversation acceptable again without
 * losing its content. The plugin itself knows no provider: the user selects the
 * providers it may act on.
 *
 * This plugin intercepts `llm/stream`, folds all but the most recent turns into a
 * single user message carrying a text transcript, and streams the flattened
 * request instead. Because the agent loop rebuilds every request from the session
 * log, the rewrite is applied per request; the session log, the UI transcript and
 * resume behaviour stay untouched.
 */
import { appendFile } from 'node:fs/promises'

import z from '@deepseek-ai/schemastery'

import { APPLIED, streamWithFlatten } from './stream.js'
import { appliesToProvider, createUpstreamRecovery } from './retry.js'

/** Defaults for fields a hand-written patch may omit. */
const DEFAULTS = {
  enabled: true,
  providers: [],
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
 * remounting the row. The card in `client.js` writes `providers` through the same
 * form, so a non-live field would leave the user with nothing to edit.
 */
export const Config = z.object({
  enabled: z
    .boolean()
    .default(true)
    .description('Fold older turns when a conversation grows past the limit.')
    .volatile(),
  providers: z
    .array(z.string())
    .default([])
    .description(
      'Provider ids the user selects for this capability; `*` selects every provider. Empty keeps the plugin inactive.',
    )
    .volatile(),
  flattenAtSteps: z
    .number()
    .default(90)
    .description('First fold threshold; between folds the unfolded tail stays below this value.')
    .volatile(),
  keepRecentSteps: z
    .number()
    .default(12)
    .description('Minimum unfolded tail kept as original assistant/tool messages; clamped below the threshold.')
    .volatile(),
  retryOnLimitError: z
    .boolean()
    .default(true)
    .description('When a turn-limit error arrives anyway, fold and retry the request instead of failing the turn.')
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
    .description('Keep archived reasoning text inside the fold; turn off to skip reasoning blocks entirely.')
    .volatile(),
  maxTextChars: z
    .number()
    .default(0)
    .description('Characters kept per folded text block; 0 keeps every character.')
    .volatile(),
  maxToolChars: z
    .number()
    .default(0)
    .description('Characters kept per folded tool result; 0 keeps every character.')
    .volatile(),
  maxFlatChars: z
    .number()
    .default(0)
    .description('Total character budget across all archived user-message blocks; 0 keeps everything.')
    .volatile(),
  tracePath: z
    .string()
    .default('')
    .description('Optional file that receives one JSON line per folded request.')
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
 * Install the `llm/stream` listener and the provider directory the settings card reads.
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
      return streamWithFlatten(host, settings, options, next)
    },
    { global: true },
  )
  // Transient upstream failures are recovered here, not inside the stream: the loop
  // restarts the step with a fresh attempt, which is the only retry that cannot
  // collide with the failed attempt's block indices.
  const recoverUpstream = createUpstreamRecovery({
    readSettings: () => readSettings(config),
    logger: ctx.logger,
  })
  ctx.on('agent/request-error', (payload, next) => recoverUpstream(payload, next))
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
    sent: measure(plan.messages),
    before: measure(options.messages ?? []),
  }
  appendFile(target, `${JSON.stringify(record)}\n`).catch((error) => {
    ctx.logger.warn(`turn-limit-flatten: cannot write ${target}: ${error.message}`)
  })
}
