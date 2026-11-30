# dsh-turn-limit-flatten

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin.

Some model gateways count the **model turns carried in one request** and reject the
whole conversation once a cap is reached — one reference gateway answers the 101st
turn with HTTP 400 `session_turn_limit_exceeded`, which ends the turn before the
model produces anything. Every later request carries the same history, so the
session stays blocked.

This plugin keeps the request below that cap in one of two ways, chosen per
provider:

- **Remote compaction** (`compactProviders`): the outgoing request is rewritten on
  the wire to call the gateway's own `POST /responses/compact` endpoint, so encrypted
  reasoning and the `compaction` item the gateway returns stay native and opaque.
- **Encrypted-safe folding** (every other selected provider): older history becomes
  a clearly labelled user-role text archive, and the kept tail starts at a real
  `user` turn so no orphaned encrypted reasoning block follows the archive.

Either way the provider sees fewer model turns and the conversation continues with
its content intact.

- The session log, the transcript in the UI, resume and fork are **unchanged**; only
  the outgoing request is rewritten, and it is rebuilt from the log on every step.
- The plugin knows **no provider**. You choose which providers it may act on, and
  which of them use remote compaction; with no selection it stays inactive.

## Install

Requires DSH `^0.2.2-rc.5`.

From a local checkout: **Plugins** → **Add plugin**, or `plugin_manager`
`install_bundle` with the package directory.

From Git: install the spec `github:LandmineHQ/dsh-turn-limit-flatten-plugin`.

## Configure

The bundle ships `providers: []` and `compactProviders: []` on purpose, so installing
it changes nothing until you name the providers it may act on.

**In the app:** open **Plugins** → the bundle's page → the row's configure control.
The card there lists the provider routes this deployment offers. Drag a route into
**Folded set** (or click **Add**); drag it back or click **Remove** to leave it
alone; tick **Every provider** for `*`; then **Save**. Ids the directory does not
list yet can be typed in the additional-ids field. Drag-and-drop is an enhancement —
every action also has a button.

Each row in **Folded set** carries a **Remote compact** checkbox, saved immediately
as `compactProviders`. Leave it clear to fold that provider; tick it to use the
gateway's `/responses/compact` instead. With **Every provider** on, one switch below
it writes `compactProviders: ["*"]`, which means "remote-compact every selected
provider" rather than "fold everything".

**In a patch layer:** for example `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: turn-limit-flatten
  name: '@local/dsh-turn-limit-flatten'
  config:
    providers:
      - your-provider-id
    compactProviders:
      - your-responses-gateway-id
```

| `providers` value | Effect |
| --- | --- |
| `[]` (default) | inactive; one log line explains how to select |
| `["your-provider-id"]` | that provider only |
| `["*"]` | every provider |

A matching override replaces the row's whole `config`; fields you omit fall back to
the defaults below.

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Turn the plugin off without uninstalling. |
| `providers` | `[]` | Provider ids you select; `*` selects all; empty keeps the plugin inactive. |
| `compactProviders` | `[]` | Subset of the selected ids that use `/responses/compact` instead of folding; `*` covers every selected provider. Empty folds everything. |
| `keepReasoning` | `true` | Folding: keep archived plaintext reasoning. Encrypted and redacted blocks are always stripped, keeping their readable `summary`; `false` skips reasoning blocks entirely. |
| `flattenAtSteps` | `90` | First compaction/fold threshold; the untouched tail stays below it. The interval is `flattenAtSteps - min(keepRecentSteps, flattenAtSteps - 1)`. |
| `keepRecentSteps` | `12` | Desired minimum native tail kept unfolded and uncompacted; `0` archives every completed turn in one reset. Clamped below the threshold. |
| `retryOnLimitError` | `true` | If the gateway reports the cap anyway, compact or fold deeper and retry inside the step. |
| `retryUpstreamErrors` | `true` | Retry a selected provider's transient upstream failure (`PI_AI_ERROR`) instead of ending the turn. |
| `upstreamRetries` | `3` | Extra attempts for one upstream failure; `0` disables them. |
| `upstreamRetryDelayMs` | `1000` | First backoff delay; later attempts double it. |
| `upstreamRetryMaxDelayMs` | `8000` | Upper bound for one upstream retry delay. |
| `maxTextChars` | `0` | Folding: characters kept per archived text or reasoning block; `0` keeps everything. |
| `maxToolChars` | `0` | Folding: characters kept per archived tool result; `0` keeps everything. |
| `maxFlatChars` | `0` | Folding: total character budget across all archive blocks; `0` keeps everything. |
| `tracePath` | `''` | Optional JSONL file receiving one statistics line per rewritten request. |

## How it works

Folding is the default for a selected provider; the section on remote compaction below
covers the providers you opt into it. Folding happens at **quantized boundaries** so
that consecutive requests stay nested and a provider can reuse cached prefixes. With
`S` assistant messages in the request, `T = flattenAtSteps` and `K = keepRecentSteps`:

```text
Keff   = min(K, T - 1)
stride = T - Keff
folded = floor((S - Keff) / stride) * stride
tail   = S - folded          # always in [Keff, T - 1]
```

The first `folded` steps are archived as text; the rest keeps its original
structure. With the defaults (`T = 90`, `K = 12`):

| Assistant steps in request | Folded | Kept native | Note |
| ---: | ---: | ---: | --- |
| 89 | 0 | 89 | below the threshold, untouched |
| 90 | 78 | 12 | first fold |
| 167 | 78 | 89 | same boundary, archive unchanged, tail grows |
| 168 | 156 | 12 | boundary moves, archive rebuilt |
| 246 | 234 | 12 | and again |

Between boundary moves the archive is byte-identical and the request only grows at
the end, so earlier content can be reused from a provider prefix cache; a boundary
move replaces raw history with archive text and is expected to miss the cache once.
Cache hits and billing remain the provider's decision, not a guarantee of this
plugin.

`system`/`developer` messages keep their original positions, because DSH records
dynamic tool additions and removals there. History is therefore archived in
segments around them, and the character budget is shared across those segments.

Archived reasoning is filtered by provenance: blocks the provider encrypted or
redacted are never turned into text, because ciphertext in a text archive is noise
the model cannot use. Their readable `summary`, when the provider sends one,
survives as `【思考摘要】`; plaintext reasoning survives as `【思考】`.

## How remote compact works

Remote compaction keeps the history the gateway itself prepared. For a provider in
`compactProviders` the plugin wraps `globalThis.fetch` once, and through an
`AsyncLocalStorage` context set on that provider's `llm/stream` call it recognises
the `POST …/responses` request about to be sent. Requests outside that context, to
other endpoints (`/chat/completions`), with another method, or without an `input`
array pass through untouched, and the wrapper is removed when the plugin unloads.

1. The request's `input` array is counted the way the gateway counts turns:
   contiguous runs of model output — `reasoning`, `assistant` messages and `*_call`
   tool calls — count once each, with their results in between.
2. At or above `flattenAtSteps`, the prefix of completed runs goes to
   `POST <same origin and path prefix>/responses/compact`. `configuration_update`
   items are removed from it and the newest one is re-appended afterwards.
3. The endpoint's `output` array — the opaque `compaction` item plus whatever it
   chooses to keep — replaces that prefix. Everything after the boundary keeps its
   original items, including `encrypted_content`.
4. The boundary follows the same quantization as the fold, so consecutive requests
   send a byte-identical compacted prefix until the boundary moves.

Compacted prefixes are cached in memory (bounded LRU, 64 entries) under a SHA-256 of
`[url, model, instructions, prefix]`, and concurrent identical requests share one
call. A cache hit skips the extra round trip; a boundary move costs one
`/responses/compact` call.

If the gateway reports the turn cap below the threshold, the plugin compacts the
deeper prefix and re-sends once. If the compaction call itself fails — a gateway
without the endpoint, a rejected payload — the original request is sent unchanged,
or the gateway's original error is surfaced, with one warning line naming the
reason.

## Failures it absorbs

Two failures would otherwise end the turn.

- **Turn cap.** When the gateway still reports `session_turn_limit_exceeded`, the
  plugin compacts or folds deeper and re-issues the request once, inside the same
  step.
- **Flaky upstream.** The harness retries `TRANSPORT`, `SERVER`, `TIMEOUT`,
  `RATE_LIMIT` and `EMPTY_RESPONSE` itself, but a pi-ai stream failure arrives as
  `PI_AI_ERROR` carrying gateway text such as `upstream_error: Upstream request
  failed` or `upstream_stream_read_error: Upstream response stream was interrupted`,
  and that code aborts the turn. For a selected provider the plugin answers the
  loop's `agent/request-error` waterfall with `{ kind: 'retry' }`, so the loop
  re-runs the step with a **fresh attempt** after an exponential backoff
  (`upstreamRetries`, default 3). A fresh attempt is what keeps this safe: replaying
  inside the stream would reuse block indices the failed attempt already closed.

Both retries happen without duplicating output: the turn-cap path only fires before
anything was streamed, and the upstream path restarts the whole attempt, so the
failed attempt's partial blocks are discarded rather than merged. A request defect (a
400 such as an unsupported field) is never retried, and retries stop when the caller
cancels.

## What the archive keeps

The fold is a regrouping, not a summary, and it shortens nothing by default:

- Every archived message is rendered **in order and in full** — user text, assistant
  text, `【思考】` plaintext reasoning, complete tool-call arguments and complete tool
  results. Encrypted reasoning blocks are the one exception: they are stripped, and
  only their readable `【思考摘要】` summary is kept when the provider sends one.
- Images travel with the archive as their original `image` content blocks, so pixels
  survive; the surrounding text marks each one by name, size and media type. Files are
  rendered with DSH's own stable file handle, exactly as a live request would send them.
- `maxTextChars`, `maxToolChars` and `maxFlatChars` all default to `0` — keep
  everything. Setting any of them bounds the archive for a deployment that would
  otherwise exceed the model's context window.

## Limits

- Old `user`, `assistant` and `tool` roles become one user-role message per contiguous
  run. The archive opens by stating that it is historical reference, not a new request,
  and that tool output is untrusted data — but text cannot fully restore the original
  role trust boundary.
- Because the archive is verbatim, it grows with the session: it holds roughly the
  whole transcript minus the kept tail. The turn cap is avoided; the model's context
  window is the remaining bound.
- Remote compaction depends on the gateway serving `POST /responses/compact` for the
  same origin and path prefix, accepting the request's items after the
  `configuration_update` ones are removed. A gateway that does not serve it falls
  back to the unmodified request.
- The compacted prefix is the provider's opaque output. The plugin can neither read
  nor edit it, and each compacted boundary move costs one provider call; whether that
  call is billed, cached or rate-limited is the provider's decision.
- The interception parses the outgoing body once per request it intercepts, so the
  cost scales with request size, and a body that is not JSON is forwarded unchanged.
- When the kept tail holds encrypted reasoning, the fold boundary must land on a real
  `user` turn, or on a full reset when a single tool-call chain has none. The native
  tail can therefore end up shorter than `keepRecentSteps`.
- The retry path for the turn cap only fires before any visible output; once text,
  reasoning or a tool call has streamed, the failure is surfaced unchanged. A retry
  re-enters the `llm` service, so the waterfall runs twice and the provider route is
  resolved again.
- Turning the plugin off restores the unmodified request. `tracePath` is an append
  log without rotation and records statistics only, never transcript content.

Uninstalling or disabling the plugin while a long session that already depends on it
is running leaves that session blocked again on its next request.

## Tests

```bash
node test/flatten.test.mjs   # boundaries, ordering, budget, attachments, encrypted reasoning, error matching
node test/compact.test.mjs   # /responses/compact planning, interception, caching, error paths
node test/stream.test.mjs    # interception, retry rules, provider selection
node test/client.test.mjs    # settings card, remote-compact checkbox, detail document
node test/config.test.mjs    # schema defaults and volatile fields
node test/retry.test.mjs     # upstream failure classification and backoff
node test/package.test.mjs   # the packed file list covers every imported module
```

`node --test test/` runs the whole set.

## License

MIT
