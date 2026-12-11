/**
 * Wire-level OpenAI Responses compaction via targeted `fetch` interception.
 *
 * Only activated for providers explicitly enabled for remote compaction
 * (`compactProviders`). When such a provider sends a `POST .../responses`
 * request whose `input` array reaches the configured model-output run
 * threshold (or when the gateway rejects the request with a turn-limit error),
 * this module calls the upstream `POST .../responses/compact` endpoint with
 * the older prefix of `input` — preserving encrypted `reasoning` items
 * natively — and replaces that prefix with the returned `output` (which
 * carries the opaque `compaction` item).
 *
 * Quantized boundaries and a bounded prefix cache ensure the compacted prefix
 * stays byte-identical across subsequent steps until the next stride boundary,
 * avoiding redundant `/responses/compact` calls and preserving prompt caching.
 */
import { AsyncLocalStorage } from 'node:async_hooks'
import { createHash } from 'node:crypto'

import { isTurnLimitFailure } from './flatten.js'

/** Per-async-context metadata linking an active `llm/stream` call to its `fetch()`. */
export const requestContext = new AsyncLocalStorage()

/** Internal marker preventing our own `/responses/compact` call from being re-intercepted. */
const BYPASS = Symbol.for('dsh.turn-limit-flatten.compact-bypass')

/** Default maximum number of cached compacted prefixes kept in memory. */
const DEFAULT_CACHE_SIZE = 64

/**
 * Decide whether a selected provider is opted in to remote `/responses/compact`.
 * @param settings - resolved configuration.
 * @param provider - provider id of the current request.
 * @returns true when remote compact is enabled for this provider.
 */
export function usesRemoteCompact(settings, provider) {
  const list = Array.isArray(settings?.compactProviders)
    ? settings.compactProviders.filter((entry) => typeof entry === 'string' && entry.length > 0)
    : []
  if (list.length === 0) return false
  if (list.includes('*')) return true
  return list.includes(provider)
}

/**
 * Wrap an async iterable factory so every pull runs inside `requestContext`.
 * This lets the `fetch` interceptor identify requests belonging to remote-compact
 * providers without touching unrelated HTTP traffic.
 *
 * @param context - metadata for the active `llm/stream` request.
 * @param factory - callback that initiates the downstream stream (`next`).
 * @returns an async iterable yielding the same chunks.
 */
export function runStreamInContext(context, factory) {
  return (async function* () {
    const iterable = requestContext.run(context, factory)
    const iterator = requestContext.run(context, () => iterable[Symbol.asyncIterator]())
    try {
      while (true) {
        const step = await requestContext.run(context, () => iterator.next())
        if (step.done) return step.value
        yield step.value
      }
    } finally {
      if (typeof iterator.return === 'function') {
        await requestContext.run(context, () => iterator.return())
      }
    }
  })()
}

/**
 * Whether an OpenAI Responses `input` item is a model-output item that
 * contributes to the gateway's model-turn counter.
 * @param item - one element of `body.input`.
 * @returns true for assistant messages, reasoning items, and model tool calls.
 */
export function isModelOutputItem(item) {
  if (item === null || typeof item !== 'object') return false
  if (item.role === 'assistant') return true
  const type = typeof item.type === 'string' ? item.type : ''
  if (type === 'reasoning') return true
  if (type.endsWith('_call')) return true
  return false
}

/** Whether an OpenAI Responses `input` item is a user-role message. */
function isUserMessageItem(item) {
  if (item === null || typeof item !== 'object') return false
  if (item.role !== 'user') return false
  return item.type === undefined || item.type === 'message'
}

/**
 * Locate the starting index of every contiguous model-output run in `input`.
 * @param input - OpenAI Responses `input` array.
 * @returns indices where each model-output run begins.
 */
export function findModelRunStarts(input) {
  if (!Array.isArray(input)) return []
  const starts = []
  let inRun = false
  for (let index = 0; index < input.length; index += 1) {
    const isModel = isModelOutputItem(input[index])
    if (isModel && !inRun) starts.push(index)
    inRun = isModel
  }
  return starts
}

/**
 * Count model-output runs in an OpenAI Responses `input` array.
 * @param input - OpenAI Responses `input` array.
 * @returns number of contiguous model-output runs.
 */
export function countModelRuns(input) {
  return findModelRunStarts(input).length
}

/**
 * Decide whether an OpenAI Responses `input` array should be compacted and
 * compute the quantized split point `[prefix, tail]`.
 *
 * @param config - resolved plugin settings.
 * @param input - OpenAI Responses `input` array.
 * @param options - `{ force?: boolean }` forces compaction even below threshold.
 * @returns split plan or null when the request should pass through untouched.
 */
export function planCompact(config, input, options = {}) {
  if (!Array.isArray(input) || input.length === 0) return null
  const runStarts = findModelRunStarts(input)
  const totalRuns = runStarts.length
  if (totalRuns === 0) return null

  const threshold = Math.max(2, Math.trunc(config.flattenAtSteps ?? 90))
  if (options.force !== true && totalRuns < threshold) return null

  const requestedKeep = Math.max(0, Math.trunc(config.keepRecentSteps ?? 12))
  const keepCeiling = options.force === true ? Math.min(threshold - 1, totalRuns - 1) : threshold - 1
  const keep = Math.min(requestedKeep, keepCeiling, totalRuns)
  if (keep >= totalRuns) return null

  const stride = threshold - keep
  const reach = totalRuns - keep
  const compactedRuns = options.force === true ? reach : stride * Math.floor(reach / stride)
  if (compactedRuns <= 0) return null

  let splitIndex
  if (compactedRuns < totalRuns) {
    splitIndex = runStarts[compactedRuns]
    // Keep any user message(s) that immediately precede the first kept model run
    // attached to the tail so the kept assistant/reasoning chain retains its
    // triggering user turn verbatim.
    const floor = runStarts[compactedRuns - 1] + 1
    while (splitIndex > floor && isUserMessageItem(input[splitIndex - 1])) {
      splitIndex -= 1
    }
  } else {
    // Full compaction (`keep === 0`): keep trailing user messages in the tail
    // when there is prior history to compact.
    splitIndex = input.length
    const floor = runStarts[totalRuns - 1] + 1
    while (splitIndex > floor && isUserMessageItem(input[splitIndex - 1])) {
      splitIndex -= 1
    }
  }

  if (splitIndex <= 0) return null
  return {
    splitIndex,
    prefix: input.slice(0, splitIndex),
    tail: input.slice(splitIndex),
    totalRuns,
    compactedRuns,
    keptRuns: totalRuns - compactedRuns,
  }
}

/**
 * Strip `configuration_update` items from a prefix before calling
 * `POST /responses/compact` (which rejects them per the OpenAI specification),
 * capturing the latest explicit `reasoning` and `text` update to re-append
 * after the returned compaction window.
 *
 * @param prefix - items to send to `/responses/compact`.
 * @returns `{ compactInput, latestConfigUpdate }`.
 */
export function prepareCompactInput(prefix) {
  const compactInput = []
  let latestReasoning
  let latestText
  for (const item of prefix) {
    if (item !== null && typeof item === 'object' && item.type === 'configuration_update') {
      if (item.reasoning && item.reasoning.effort != null) latestReasoning = item.reasoning
      if (item.text && item.text.format != null) latestText = item.text
      continue
    }
    compactInput.push(item)
  }
  let latestConfigUpdate = null
  if (latestReasoning !== undefined || latestText !== undefined) {
    latestConfigUpdate = { type: 'configuration_update' }
    if (latestReasoning !== undefined) latestConfigUpdate.reasoning = latestReasoning
    if (latestText !== undefined) latestConfigUpdate.text = latestText
  }
  return { compactInput, latestConfigUpdate }
}

/**
 * Derive the `/responses/compact` URL from a `/responses` URL, preserving
 * origin, path prefix, and query parameters. Returns null if the URL is not a
 * Responses create endpoint.
 *
 * @param urlString - target request URL.
 * @returns compact endpoint URL string, or null.
 */
export function toCompactUrl(urlString) {
  try {
    const parsed = new URL(urlString)
    if (!/\/responses\/?$/.test(parsed.pathname)) return null
    parsed.pathname = parsed.pathname.replace(/\/responses\/?$/, '/responses/compact')
    return parsed.toString()
  } catch {
    return null
  }
}

/** Build a deterministic SHA-256 key for caching a compacted prefix. */
function cacheKey(compactUrl, model, instructions, compactInput) {
  return createHash('sha256')
    .update(JSON.stringify([compactUrl, model, instructions ?? '', compactInput]))
    .digest('hex')
}

/** Extract URL, method, headers, body text, and signal from `fetch(input, init)`. */
async function readFetchRequest(input, init) {
  const isRequest = typeof Request !== 'undefined' && input instanceof Request
  const url = isRequest ? input.url : input instanceof URL ? input.toString() : String(input)
  const method = (init?.method ?? (isRequest ? input.method : 'GET')).toUpperCase()
  const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined))
  const signal = init?.signal ?? (isRequest ? input.signal : undefined)

  let bodyText = null
  if (init?.body !== undefined && init?.body !== null) {
    if (typeof init.body === 'string') bodyText = init.body
    else if (init.body instanceof Uint8Array || Buffer.isBuffer(init.body)) {
      bodyText = Buffer.from(init.body).toString('utf8')
    } else if (init.body instanceof ArrayBuffer) {
      bodyText = Buffer.from(init.body).toString('utf8')
    }
  } else if (isRequest) {
    try {
      bodyText = await input.clone().text()
    } catch {
      bodyText = null
    }
  }

  return { url, method, headers, bodyText, signal }
}

/** Build headers for a JSON POST derived from the original request headers. */
function jsonHeadersFrom(originalHeaders) {
  const headers = new Headers(originalHeaders)
  headers.delete('content-length')
  headers.delete('transfer-encoding')
  headers.delete('host')
  headers.delete('connection')
  headers.set('content-type', 'application/json')
  return headers
}

/**
 * Create a wrapped `fetch` function that intercepts OpenAI Responses requests
 * originating from remote-compact providers and compacts their `input` via
 * `POST .../responses/compact`.
 *
 * @param options - collaborators.
 * @param options.baseFetch - underlying `fetch` implementation.
 * @param options.logger - Host logger (`info`, `warn`).
 * @param options.trace - optional trace hook `(settings, reqCtx, plan, trigger)`.
 * @param options.maxCacheEntries - bounded LRU size for compacted prefixes.
 * @returns wrapped `fetch` function.
 */
export function createCompactFetch(options) {
  const baseFetch = options.baseFetch
  const logger = options.logger ?? { info() {}, warn() {} }
  const maxCacheEntries = Number.isFinite(options.maxCacheEntries) ? options.maxCacheEntries : DEFAULT_CACHE_SIZE
  const cache = new Map()
  const inflight = new Map()

  function cacheGet(key) {
    if (!cache.has(key)) return undefined
    const value = cache.get(key)
    cache.delete(key)
    cache.set(key, value)
    return value
  }

  function cacheSet(key, value) {
    if (cache.has(key)) cache.delete(key)
    cache.set(key, value)
    if (cache.size > maxCacheEntries) {
      const oldest = cache.keys().next().value
      cache.delete(oldest)
    }
  }

  /**
   * Compact `plan.prefix` via `POST .../responses/compact` with caching and
   * in-flight deduplication.
   */
  async function compactPrefix(compactUrl, originalHeaders, body, plan, signal) {
    const { compactInput, latestConfigUpdate } = prepareCompactInput(plan.prefix)
    const instructions = typeof body.instructions === 'string' && body.instructions.length > 0 ? body.instructions : undefined
    const key = cacheKey(compactUrl, body.model, instructions, compactInput)

    const cached = cacheGet(key)
    if (cached !== undefined) return { items: cached, cacheHit: true }

    let pending = inflight.get(key)
    if (pending === undefined) {
      pending = (async () => {
        try {
          const headers = jsonHeadersFrom(originalHeaders)
          headers.set('accept', 'application/json')
          const compactPayload = { model: body.model, input: compactInput }
          if (instructions !== undefined) compactPayload.instructions = instructions

          const response = await baseFetch(compactUrl, {
            method: 'POST',
            headers,
            body: JSON.stringify(compactPayload),
            signal,
            [BYPASS]: true,
          })
          if (!response.ok) {
            const detail = await response.text().catch(() => '')
            throw new Error(`HTTP ${response.status}: ${detail.slice(0, 200)}`)
          }
          const data = await response.json()
          if (!Array.isArray(data?.output) || data.output.length === 0) {
            throw new Error('compact response missing non-empty output array')
          }
          const result = latestConfigUpdate ? [...data.output, latestConfigUpdate] : [...data.output]
          cacheSet(key, result)
          return result
        } finally {
          inflight.delete(key)
        }
      })()
      inflight.set(key, pending)
    }

    const items = await pending
    return { items, cacheHit: false }
  }

  /** Send a rewritten Responses request using the original request options. */
  function sendRewritten(url, init, originalHeaders, rewrittenBody, signal) {
    const headers = jsonHeadersFrom(originalHeaders)
    const nextInit = init ? { ...init } : {}
    nextInit.method = 'POST'
    nextInit.headers = headers
    nextInit.body = JSON.stringify(rewrittenBody)
    if (signal !== undefined) nextInit.signal = signal
    return baseFetch(url, nextInit)
  }

  return async function compactFetch(input, init) {
    if (init?.[BYPASS] === true) return baseFetch(input, init)
    const active = requestContext.getStore()
    if (active === undefined || !usesRemoteCompact(active.settings, active.provider)) {
      return baseFetch(input, init)
    }

    const req = await readFetchRequest(input, init)
    if (req.method !== 'POST' || req.bodyText === null) return baseFetch(input, init)
    const compactUrl = toCompactUrl(req.url)
    if (compactUrl === null) return baseFetch(input, init)

    let body
    try {
      body = JSON.parse(req.bodyText)
    } catch {
      return baseFetch(input, init)
    }
    if (body === null || typeof body !== 'object' || !Array.isArray(body.input) || typeof body.model !== 'string') {
      return baseFetch(input, init)
    }

    const settings = active.settings
    const proactive = planCompact(settings, body.input)
    if (proactive !== null) {
      try {
        const { items, cacheHit } = await compactPrefix(compactUrl, req.headers, body, proactive, req.signal)
        const nextInput = [...items, ...proactive.tail]
        logger.info(
          `turn-limit-flatten: ${active.provider}/${body.model} compact (threshold, ${cacheHit ? 'cache' : 'remote'}): ` +
            `compacted ${proactive.compactedRuns}/${proactive.totalRuns} runs ` +
            `(${proactive.prefix.length} -> ${items.length} items), kept ${proactive.keptRuns} runs`,
        )
        if (typeof options.trace === 'function') {
          options.trace(settings, active, { ...proactive, compactedItems: items.length, cacheHit }, 'compact-threshold')
        }
        return sendRewritten(req.url, init, req.headers, { ...body, input: nextInput }, req.signal)
      } catch (error) {
        const failure = error?.message ?? String(error)
        logger.warn(
          `turn-limit-flatten: ${active.provider}/${body.model} /responses/compact failed (${failure}); ` +
            `sending original request`,
        )
        // A failed attempt is the one outcome the original request hides completely, so
        // the trace file records it too; otherwise "nothing happened" and "the endpoint
        // refused" are indistinguishable from outside.
        if (typeof options.trace === 'function') {
          options.trace(settings, active, { ...proactive, compactedItems: 0, cacheHit: false, error: failure }, 'compact-failed')
        }
        return baseFetch(input, init)
      }
    }

    const response = await baseFetch(input, init)
    if (response.ok || settings.retryOnLimitError === false) return response

    const errorText = await response.text()
    if (!isTurnLimitFailure({ code: '', message: errorText })) {
      return new Response(errorText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }

    const forced = planCompact(settings, body.input, { force: true })
    if (forced === null) {
      logger.warn(`turn-limit-flatten: ${active.provider} reported its turn limit; input could not be compacted further`)
      return new Response(errorText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }

    try {
      const { items, cacheHit } = await compactPrefix(compactUrl, req.headers, body, forced, req.signal)
      const nextInput = [...items, ...forced.tail]
      logger.info(
        `turn-limit-flatten: ${active.provider}/${body.model} compact (turn-limit error, ${cacheHit ? 'cache' : 'remote'}): ` +
          `compacted ${forced.compactedRuns}/${forced.totalRuns} runs ` +
          `(${forced.prefix.length} -> ${items.length} items), kept ${forced.keptRuns} runs`,
      )
      if (typeof options.trace === 'function') {
        options.trace(settings, active, { ...forced, compactedItems: items.length, cacheHit }, 'compact-turn-limit-error')
      }
      return sendRewritten(req.url, init, req.headers, { ...body, input: nextInput }, req.signal)
    } catch (error) {
      const failure = error?.message ?? String(error)
      logger.warn(
        `turn-limit-flatten: ${active.provider}/${body.model} forced /responses/compact failed (${failure}); ` +
          `surfacing original error`,
      )
      if (typeof options.trace === 'function') {
        options.trace(settings, active, { ...forced, compactedItems: 0, cacheHit: false, error: failure }, 'compact-forced-failed')
      }
      return new Response(errorText, {
        status: response.status,
        statusText: response.statusText,
        headers: response.headers,
      })
    }
  }
}
