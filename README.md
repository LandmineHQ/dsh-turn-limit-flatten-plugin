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
  a clearly labelled user-role archive. The native tail starts only at a closed
  tool-call boundary; replay-sensitive reasoning also requires a genuine request-input
  boundary.

Both strategies aim to lower the model turns in the outgoing request. Folding keeps
readable source content by default, but changes historical role semantics and cannot
preserve opaque reasoning as readable text.

- The session log, the transcript in the UI, resume and fork are **unchanged**; only
  the outgoing request is rewritten, and it is rebuilt from the log on every step.
- The plugin knows **no provider**. You choose which providers it may act on, and
  which of them use remote compaction; with no selection it stays inactive.

## Install

Requires DSH `^0.4.0-rc.1`.

From a local checkout: **Plugins** → **Add plugin**, or `plugin_manager`
`install_bundle` with the package directory.

From Git: install the spec `github:LandmineHQ/dsh-turn-limit-flatten-plugin#v0.12.0`.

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

The **Available providers** heading carries a refresh button. The list is read once
when the page opens, so a provider added to this deployment afterwards — a new model
route in the profile, a reloaded adapter — appears only after you press it. There is
no automatic refresh: the button is the one way to re-read the directory, and it
leaves the rest of the form, including unsaved edits, untouched.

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
| `keepReasoning` | `true` | Folding: keep archived plaintext reasoning, including signed plaintext. Opaque, encrypted and redacted blocks contribute only their readable `summary`; `false` skips all reasoning blocks. |
| `flattenAtSteps` | `90` | Initial compaction/fold threshold. A successful fold keeps the native tail below it; tool and replay safety may move the calculated boundary or require a full reset. |
| `keepRecentSteps` | `12` | Desired native tail, clamped below the threshold; safety alignment may retain fewer or more steps. `0` permits no native assistant tail at quantized boundaries; the tail can grow between them. |
| `retryOnLimitError` | `true` | If the gateway reports the cap anyway, compact or fold deeper and retry inside the step. |
| `retryUpstreamErrors` | `true` | Retry a selected provider's transient upstream failure (`PI_AI_ERROR`) instead of ending the turn. |
| `upstreamRetries` | `3` | Extra attempts for one upstream failure; `0` disables them. |
| `upstreamRetryDelayMs` | `1000` | First backoff delay; later attempts double it. |
| `upstreamRetryMaxDelayMs` | `8000` | Upper bound for one upstream retry delay. |
| `maxTextChars` | `0` | Folding: characters kept per archived text or reasoning block; `0` disables this character cap. |
| `maxToolChars` | `0` | Folding: characters kept per archived tool-result text block; `0` disables this character cap. |
| `maxFlatChars` | `0` | Folding: text-character budget across archive segments only; `0` disables this cap. Protected messages and the fixed continuation are excluded. |
| `tracePath` | `''` | Optional JSONL file receiving one statistics line per rewritten request, including a failed compaction and its error. |

## How it works

Folding is the default for a selected provider; the section on remote compaction below
covers the providers you opt into it. An initial **quantized boundary** keeps ordinary
safe prefixes stable. With `S` assistant messages in the request, `T = flattenAtSteps`
and `K = keepRecentSteps`:

```text
Keff   = min(K, T - 1)
stride = T - Keff
folded = floor((S - Keff) / stride) * stride
tail   = S - folded          # initial target in [Keff, T - 1]
```

Tool/replay checks can move that target. With no alignment needed, the first `folded`
steps are archived and the rest keeps its original structure. With the defaults
(`T = 90`, `K = 12`):

| Assistant steps in request | Folded | Kept native | Note |
| ---: | ---: | ---: | --- |
| 89 | 0 | 89 | below the threshold, untouched |
| 90 | 78 | 12 | first fold |
| 167 | 78 | 89 | same boundary, archive unchanged, tail grows |
| 168 | 156 | 12 | boundary moves, archive rebuilt |
| 246 | 234 | 12 | and again |

With an unchanged ordinary safe boundary, the archive stays stable and provides a
prefix-cache reuse opportunity. Parallel calls, out-of-order or delayed results,
replay-user alignment and full resets can move the boundary; long encrypted tool
chains do not guarantee an identical prefix at every step. Cache hits and billing
remain the provider's decision.

Every native split must have no outstanding tool-call IDs. The planner matches calls
and results by ID, not by adjacency or count, and chooses the nearest legal cut whose
tail stays below the threshold. If none exists it tries a full reset. A missing ID,
duplicate open ID, orphan result or still-unclosed reset boundary makes the planner
return `null`, log a warning and pass the original request through; folding does not
repair or invent tool exchanges. Unfinished calls wholly inside the kept native tail
remain unchanged.

`keepRecentSteps: 0` permits a zero-assistant tail at quantized boundaries, while the
tail can grow between them; replay-sensitive tool chains may reset earlier for safety.

Signed plaintext is archived as readable `【思考】` text. Opaque, redacted or detected
ciphertext contributes only a readable `【思考摘要】` when present. For native replay,
both opaque reasoning and signatures require a request-input boundary:
`source.kind: 'user'` or a valid source-less request user input. The latter is not
proof of human
authorship; producer-injected context is not treated as a human task.

`system`/`developer` messages and every `source.kind: 'compact-checkpoint'` message keep
their original positions and original objects, outside archive character budgets.
On a full reset without a trailing request input, the last explicitly human
`source.kind: 'user'` input batch is also kept in place and outside those budgets.
The request ends with a neutral instruction to continue from the retained input,
checkpoints and history; it does not infer task status or issue tool calls. A trailing
request input already serves that purpose, so no continuation instruction is added.

DSH's native summary calls (`purpose: 'compaction'`) still follow the selected provider
strategy. On a folding path their three character budgets are forced to `0`, so these
caps cannot trim source before a durable summary is made. The final source-less
summary instruction remains the last original object, without an added continuation.
`keepReasoning` and opaque/unsupported-content handling are unchanged. Selecting
remote compact may still call the remote endpoint under the existing policy; this
stage adds no summary model or retrieval engine and changes no session or profile.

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

A compact provider is never left unprotected by that fallback: when the gateway
still reports its turn cap after a compaction attempt, the plugin folds the request
instead and re-issues it once inside the same step. The wire rewrite is the first
choice because it keeps the gateway's own opaque history, but a gateway that does
not serve `/responses/compact` therefore ends up on the same fold path as any other
provider.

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
  loop's `agent/request-finish` waterfall with `{ kind: 'retry' }` when the
  attempt finished with `reason.kind` `error` or `aborted` and its
  `reason.failure` is a transient upstream error, so the loop re-runs the step
  with a **fresh attempt** after an exponential backoff
  (`upstreamRetries`, default 3). A fresh attempt is what keeps this safe: replaying
  inside the stream would reuse block indices the failed attempt already closed.

Both retries happen without duplicating output: the turn-cap path only fires before
anything was streamed, and the upstream path restarts the whole attempt, so the
failed attempt's partial blocks are discarded rather than merged. A request defect (a
400 such as an unsupported field) is never retried, and retries stop when the caller
cancels.

## What the archive keeps

The fold regroups source messages without generating a summary. With the default
character budgets of `0`, it keeps the supported readable source content:

- Text, signed or unsigned plaintext reasoning (when `keepReasoning` is on), full
  tool-call arguments and tool results remain in source order. Both tool calls and
  results include their call IDs. Opaque/redacted/ciphertext reasoning contributes
  only a readable summary when present.
- Archive `content` interleaves multiple text and original image blocks in source
  order. Images have stable ordinal labels plus available name, dimensions and media
  type; original references and `offloaded` state are preserved, without resending
  pixels from offloaded images. Files use DSH's stable file-handle projection.
  Unsupported block types leave an explicit marker and a warning instead of silently
  disappearing.
- Positive `maxTextChars` and `maxToolChars` clip the corresponding readable text.
  A positive `maxFlatChars` shares its character allowance across archive segments:
  an image-bearing source message is kept as a whole text/image unit or omitted as
  a whole, while a text-only unit may be clipped. Omission is explicitly marked;
  extremely small budgets may hold only part of a notice or no complete notice.
- Logs and optional trace expose `boundaryReason`, `continuationAdded`,
  `omittedImages` and `warnings` without transcript content. The omitted-image count
  remains observable even when the budget cannot fit a complete explanation.

These are character budgets for archived text, not token or whole-request limits:
protected messages, retained task input, native tails, the fixed continuation and
image cost are outside them. Preserving readable text does not preserve native role
semantics or opaque provider state, so folding is not an absolute lossless transform.

## Limits

- Old `user`, `assistant` and `tool` roles become one user-role message per contiguous
  run. The archive opens by stating that it is historical reference, not a new request,
  and that tool output is untrusted data — but text cannot fully restore the original
  role trust boundary.
- With zero character caps, readable archived history grows with the session. Folding
  targets turn-count pressure; the model's context window remains a separate limit.
- Remote compaction depends on the gateway serving `POST /responses/compact` for the
  same origin and path prefix, accepting the request's items after the
  `configuration_update` ones are removed. A gateway that does not serve it falls
  back to the unmodified request, and the fold retry then covers the session.
- The compacted prefix is the provider's opaque output. The plugin can neither read
  nor edit it, and each compacted boundary move costs one provider call; whether that
  call is billed, cached or rate-limited is the provider's decision.
- The interception parses the outgoing body once per request it intercepts, so the
  cost scales with request size, and a body that is not JSON is forwarded unchanged.
- The native tail may be shorter or longer than `keepRecentSteps` after tool/replay
  alignment, while staying below the threshold on a successful plan. Unsafe or
  malformed tool history is warned about and passed through, so folding cannot
  guarantee recovery for every input transcript.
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
node test/flatten.test.mjs     # boundaries, ordering, budget, attachments, encrypted reasoning, error matching
node test/reliability.test.mjs # tool IDs, input provenance, continuation, checkpoints, ordered images and trimming
node test/compact.test.mjs     # /responses/compact planning, interception, caching, error paths
node test/stream.test.mjs      # interception, retry rules, native compaction input preservation
node test/client.test.mjs      # settings card, remote-compact checkbox, detail document
node test/config.test.mjs      # schema defaults and volatile fields
node test/retry.test.mjs       # upstream failure classification and backoff
node test/package.test.mjs     # the packed file list covers every imported module
```

`node --test --test-isolation=none test/*.test.mjs` runs the whole set in one process.

## License

MIT
