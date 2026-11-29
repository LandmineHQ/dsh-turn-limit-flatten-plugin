# dsh-turn-limit-flatten

A [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (DSH) plugin.

Some model gateways count the **model turns carried in one request** and reject the
whole conversation once a cap is reached — one reference gateway answers the 101st
turn with HTTP 400 `session_turn_limit_exceeded`, which ends the turn before the
model produces anything. Every later request carries the same history, so the
session stays blocked.

This plugin folds older history into a clearly labelled user-role text archive
before the cap is reached and keeps a bounded recent tail in its native
assistant/tool structure. The provider then sees far fewer model turns, and the
conversation continues with its content intact.

- The session log, the transcript in the UI, resume and fork are **unchanged**; only
  the outgoing request is rewritten, and it is rebuilt from the log on every step.
- The plugin knows **no provider**. You choose which providers it may act on; with
  no selection it stays inactive.

## Install

Requires DSH `^0.2.2-rc.5`.

From a local checkout: **Plugins** → **Add plugin**, or `plugin_manager`
`install_bundle` with the package directory.

From Git: install the spec `github:LandmineHQ/dsh-turn-limit-flatten-plugin`.

## Configure

The bundle ships `providers: []` on purpose, so installing it changes nothing until
you name the providers to fold.

**In the app:** open **Plugins** → the bundle's page → the row's configure control.
The card there lists the provider routes this deployment offers. Drag a route into
**Folded set** (or click **Add**); drag it back or click **Remove** to leave it
alone; tick **Every provider** for `*`; then **Save**. Ids the directory does not
list yet can be typed in the additional-ids field. Drag-and-drop is an enhancement —
every action also has a button.

**In a patch layer:** for example `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: turn-limit-flatten
  name: '@local/dsh-turn-limit-flatten'
  config:
    providers:
      - your-provider-id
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
| `enabled` | `true` | Turn the fold off without uninstalling. |
| `providers` | `[]` | Provider ids you select; `*` selects all; empty keeps the plugin inactive. |
| `keepReasoning` | `true` | Keep archived reasoning text in the fold; `false` skips reasoning blocks entirely. |
| `flattenAtSteps` | `90` | First fold threshold; the unfolded tail stays below it. The fold interval is `flattenAtSteps - min(keepRecentSteps, flattenAtSteps - 1)`. |
| `keepRecentSteps` | `12` | Desired minimum unfolded tail kept in native structure; clamped below the threshold. |
| `retryOnLimitError` | `true` | If the gateway reports the cap anyway, fold deeper and retry inside the step. |
| `retryUpstreamErrors` | `true` | Retry a selected provider's transient upstream failure (`PI_AI_ERROR`) instead of ending the turn. |
| `upstreamRetries` | `3` | Extra attempts for one upstream failure; `0` disables them. |
| `upstreamRetryDelayMs` | `1000` | First backoff delay; later attempts double it. |
| `upstreamRetryMaxDelayMs` | `8000` | Upper bound for one upstream retry delay. |
| `maxTextChars` | `0` | Characters kept per archived text or reasoning block; `0` keeps everything. |
| `maxToolChars` | `0` | Characters kept per archived tool result; `0` keeps everything. |
| `maxFlatChars` | `0` | Total character budget across all archive blocks; `0` keeps everything. |
| `tracePath` | `''` | Optional JSONL file receiving one statistics line per folded request. |

## How it works

Folding happens at **quantized boundaries** so that consecutive requests stay
nested and a provider can reuse cached prefixes. With `S` assistant messages in the
request, `T = flattenAtSteps` and `K = keepRecentSteps`:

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

## Failures it absorbs

Two failures would otherwise end the turn.

- **Turn cap.** When the gateway still reports `session_turn_limit_exceeded`, the
  plugin folds deeper and re-issues the request once, inside the same step.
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
  text, `【思考】` reasoning, complete tool-call arguments and complete tool results.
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
node test/flatten.test.mjs   # boundaries, ordering, budget, attachments, error matching
node test/stream.test.mjs    # interception, retry rules, provider selection
```

## License

MIT
