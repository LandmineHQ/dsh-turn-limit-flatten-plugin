# Design: turn-limit folding and remote compaction

What the plugin is for, how its two request transforms work, and what each
deliberately gives up. Usage and configuration live in the [README](../README.md).

## 1. The problem

Some OpenAI-Responses-compatible gateways count the model outputs carried in a
single request payload. The reference gateway answers a request holding 100 model
output segments with `session_turn_limit_exceeded`, and a later request that adds one
user question still carries the same history, so it stays rejected.

Probes against that gateway (2026-11-28) fixed three properties the design relies on:

- The counter is derived from the request payload, not from server-side session
  state: a brand-new `prompt_cache_key` was rejected exactly like the blocked
  session's key, and an already-blocked key passed again once the model turns were
  folded.
- One count is charged per model-output run: an assistant message plus all tool calls
  of that step count once (20 steps × 5 grouped tool calls passed), while tool calls
  separated from their message by tool results count again.
- Demoting assistant messages to user messages is not enough while the step's
  `function_call` items are still present; tool calls and tool results must be
  rendered as plain text too.

The plugin rewrites **only the request view** sent to the selected providers, in one
of two ways: older turns become an archived text transcript and the most recent
stretch keeps DSH's native assistant, tool-call and tool-result structure, or the
gateway's own `/responses/compact` endpoint is asked to replace the older items with
its opaque compaction item. Neither migrates session storage, compacts DSH's own
records, or permanently changes historical roles.

## 2. Where the transform runs

The plugin registers a global listener on the Host's `llm/stream` waterfall and
computes a **pure plan** over the request's `messages`:

1. Count assistant messages as a conservative proxy for provider turns.
2. At a fold boundary, choose a history prefix and render its `user`/`assistant`/
   `tool` messages into one or more user-role text archives.
3. Leave `system`/`developer` and `source.kind: 'compact-checkpoint'` messages in
   place as their original objects, outside archive character budgets.
4. Keep the native assistant/tool tail only at an ID-closed boundary. Preserve pending
   request input as original messages; on a full reset with none in the tail, keep
   the latest explicit human input batch in place and add a neutral continuation.
5. Hand the transformed object to the LLM service only. Nothing is appended to the
   session log: the next step rebuilds the request from the log and derives the view
   again with the same function.

Folding is therefore a **request-level derived view**, not stored state. Restart,
resume and fork never observe rewritten history.

### 2.1 A second transform point: the wire

Remote compaction cannot be expressed as a rewritten `messages` array. The endpoint
returns provider-specific opaque items, and the request that carries them is the HTTP
body, not DSH's `Message[]`. That rewrite therefore runs one layer lower:

- `apply` wraps `globalThis.fetch` once inside a `ctx.effect`, and restores the
  previous function when the plugin unloads or the effect is disposed.
- The `llm/stream` listener for a compact provider launches `next`, and every later
  `iterator.next()`, inside
  `AsyncLocalStorage.run({ provider, model, sessionId, settings }, …)`. The adapter's
  own `fetch` call inherits that store even though the adapter knows nothing about
  the plugin, and a stream body that pulls later stays inside the same context.
- The wrapper reads the store. With no store, or with a provider that is not in
  `compactProviders`, it forwards to the base `fetch` unchanged; so do requests to
  other endpoints, other methods, non-JSON bodies and bodies without an `input`
  array.
- Its own `/responses/compact` call carries a symbol-keyed marker that the wrapper
  checks first, so the call cannot re-enter the interception.

The context is what keeps a process-wide hook narrow: the plugin never inspects
traffic it did not start, and requests in flight for other providers are untouched.

## 3. Quantized boundaries

With `T = flattenAtSteps`, `K = keepRecentSteps`, and `S` assistant messages in the
request:

```text
Keff   = min(K, T - 1)
stride = T - Keff
reach  = S - Keff
folded = floor(reach / stride) * stride      # 0 while S < T
tail   = S - folded                          # initial target in [Keff, T - 1]
```

This gives an initial target, not permission to split an interaction:

- `Keff < T` keeps the arithmetic target below the threshold. Every successful native
  tail must also remain below it after safety alignment.
- At an unchanged ordinary safe boundary, quantization keeps the archived prefix
  stable and creates a provider prefix-cache reuse opportunity. Tool/replay alignment
  and full resets can change it; a long encrypted tool chain may rebuild the archive
  after every step. Cache hits and billing require provider evidence.
- A boundary move changes the archive. The desired `keepRecentSteps` is not a minimum
  reservation: safety can retain fewer or more steps.

Without alignment, the defaults (`T = 90`, `K = 12`, `stride = 78`) give: 89 → no fold;
90 → 78/12; 167 → 78/89; 168 → 156/12; 246 → 234/12.

The planner first validates tool history by call ID. Parallel calls, out-of-order
results and results delayed across assistant messages stay open until their matching
results arrive. Every native cut must have no open ID. A missing call ID, duplicate
open ID or unmatched result returns `null` with a warning; the stream passes the
original request through. The plugin never repairs history or invents tool results.
Unfinished calls wholly inside the kept native tail remain unchanged.

For a valid transcript it chooses the nearest legal boundary below the tail threshold,
preferring a deeper fold on equal distance. Replay-sensitive tails additionally need
an input boundary (§5). If no candidate works it tries a full reset; an unclosed reset
boundary also warns and returns `null`.

`keepRecentSteps: 0` permits a zero-assistant native tail at a quantized boundary;
it does not force a reset on every request. The native tail grows between boundaries
(for example `S=5, T=4` can fold 4 and keep 1). A replay-sensitive tool chain may
require an earlier reset for safety. When a full reset is selected, completed turns
are archived, while any trailing request input and intervening protected context stay
native. If no
request input remains in the tail, the last batch of explicit `source.kind: 'user'`
messages is kept as the original objects at its original position, outside archive
budgets, and a neutral continuation is appended. It asks the model to continue from
the retained input, checkpoints and history without inferring task status or
reissuing completed tool operations. Source-less inputs may satisfy tail/boundary
checks, but are not promoted to an explicitly human task batch. A tail that already
contains request input needs no continuation.

A fallback covers a wrong estimate: if the gateway reports the cap before visible
output, a forced plan targets a deeper fold and re-issues once inside the step. It
uses the same ID and replay checks and may need a full reset.

## 4. Remote compaction on the wire

`compact.js` mirrors the fold's arithmetic over the wire body instead of over DSH
messages.

**Counting.** Model-output runs are contiguous stretches of `reasoning` items,
`assistant` messages and `*_call` tool calls; tool results between them belong to the
run. That matches the counting rule the probes on the reference gateway
established, and it is why a run is the unit of the boundary rather than one message.

**Boundary.** `T = flattenAtSteps` and `K = keepRecentSteps` give the same
`stride`/`reach`/`compactedRuns` arithmetic as §3, applied to run starts instead of
assistant-message indexes. Two alignment rules keep the tail valid:

- user messages immediately before the first kept run move into the tail, so the kept
  model chain keeps its triggering question verbatim;
- with `K = 0` and a quantized plan covering every model-output run, only the trailing
  user input remains; the model tail can still grow between boundaries.

**Call.** The prefix goes to `POST …/responses/compact` on the same origin, path
prefix and query as the original request. `configuration_update` items are removed
first — the endpoint rejects them — and the newest `reasoning`/`text` update is
appended after the returned items. `content-length`, `transfer-encoding`, `host` and
`connection` are dropped from the copied headers; everything else, including
authorization, is forwarded.

**Response.** The returned `output` array replaces the compacted prefix; the tail is
appended unchanged, `encrypted_content` and all. A response without a non-empty
`output` array is treated as a failure rather than an empty compaction.

**Caching.** The cache key is a SHA-256 over `[url, model, instructions, prefix]`,
which is stable exactly while the boundary is stable. The cache is an LRU bounded at
64 entries, and an in-flight map lets concurrent identical requests share one call.
A cached prefix costs no round trip; a boundary move costs one compact call.

**Failure paths.** A proactive compact that throws logs one warning and sends the
original request. A turn-limit rejection below the threshold triggers a forced plan
(`keep` reduced to the ceiling) and one re-send; if the forced compact also fails,
the gateway's original error is re-created and returned. A response that is not
recognised as a turn-limit failure is re-created unchanged, so the caller sees the
gateway's error, not a proxied body.

**Fold fallback.** A compact provider still has to survive a gateway that does not
implement the endpoint: every failed attempt leaves the original request in place,
so without a second line of defence the provider would be as unprotected as an
installation that never selected it. `streamWithCompactFallback` therefore drives
the compact provider's stream and, when the attempt finishes with a turn-limit
failure and nothing visible has streamed, folds the request through `retryFolded`
and re-issues it once inside the same step when §3's safety checks produce a plan.
The wire rewrite stays the first choice because it keeps the gateway's opaque items;
a refused unsafe fold leaves the original failure intact.

## 5. Reasoning and native replay safety

Opaque reasoning cannot become useful transcript text. Its provider state must not
be pasted into a user archive, while signed plaintext is still readable source.

**Detection.** `redacted`, `encrypted`, `encrypted_content`, `encryptedContent`,
`redacted_thinking` or opaque `data`, including aligned replay metadata, identify
opaque state. Ciphertext-shaped text remains a conservative fallback (`gAAAAA…`, a
long unbroken base64-like token, or JSON naming `encrypted_content`). A `signature`
or `thinkingSignature` alone is not ciphertext evidence.

**Archiving.** Opaque/redacted/ciphertext blocks contribute only a readable `summary`
as `【思考摘要】…`, if supplied. Readable reasoning, including signed plaintext,
keeps its `【思考】…` text. `keepReasoning: false` still skips all reasoning; this
switch is not changed for native compaction requests.

**Native boundary.** Opaque reasoning and signatures both make the native tail
replay-sensitive. Its closed tool boundary must also begin at request user input:
`role: 'user'` with explicit `source.kind: 'user'`, or a valid source-less
`RequestUserInput`. A source-less request is a legal boundary, not proof that a human
wrote it. Known producer context is not human task input and cannot establish this
boundary. The search can cross producer context and protected messages between the
input and assistant while preserving their order. If no legal below-threshold tail
exists, §3's full reset applies.

## 6. What an archive contains

Folding regroups source messages and generates no summary. With zero character caps
it preserves supported readable content under `keepReasoning`; native roles and
opaque state are not preserved as an absolute lossless representation.

- Ordinary messages render as `用户：` / `助手：` / `工具结果 <callId>：`; producer
  user-role messages are labelled as context with their provenance.
- Calls render as `调用工具 <name>(<full arguments>) [调用 ID：<id>]`; results carry
  the same ID. Call arguments are not individually clipped.
- Reasoning follows §5 and retains its position among the source blocks.
- The header describes quoted history and untrusted tool output, and states that
  omissions/truncation are marked. It does not claim an intact transcript or all
  original images after clipping.
- `system`/`developer`, every `source.kind: 'compact-checkpoint'` message and any
  explicitly preserved active input split the archives into segments. Those
  protected messages retain their original positions and objects and never consume
  archive character allowance.
- Archive `content` interleaves text and original image blocks in source order.
  Stable image ordinals accompany available name, dimensions and media type. Original
  image references and `offloaded` state remain unchanged: offloaded pixels are not
  resent. Files use DSH's stable read-only file-handle projection.
- Unsupported content types leave an explicit marker and add a warning instead of
  disappearing silently.

## 7. Character budget and native summary calls

All three caps default to `0`: no character clipping for supported readable content,
subject to reasoning policy and opaque-state handling.

- `maxTextChars` (`0`): per archived text or reasoning block.
- `maxToolChars` (`0`): per archived tool-result text block.
- `maxFlatChars` (`0`): text characters across **all** archive segments.

For positive `maxFlatChars`, the total allowance is divided across segments. Each
segment reserves an omission notice and selects head/recent-tail units. An
image-bearing source message is indivisible under this total budget: keep the whole
rendered text/image unit or omit the entire unit. Text-only units may be clipped.
Only images from omitted units disappear; retained image explanations stay paired
with their original image blocks. Extremely small allowances may fit only part of an
omission notice, or no complete notice; warnings and `omittedImages` keep this
observable without claiming the archive is complete.

The allowance counts archived **text characters**, not tokens, images or the whole
request. It excludes native tails, protected checkpoints/system/developer messages,
retained active human input and the fixed continuation instruction. Positive per-text
caps still apply when rendering a retained image-bearing unit; total-budget atomicity
is not a promise that those independent caps are disabled.

Native DSH summary requests (`purpose: 'compaction'`) continue through provider
selection. On folding paths `stream.js` forces `maxTextChars`, `maxToolChars` and
`maxFlatChars` to `0`, preventing this plugin's character caps from deleting summary
source. `keepReasoning` remains unchanged, and opaque/unsupported content follows the
same rules above. The last source-less summary instruction stays the last original
message object and suppresses the full-reset continuation. A remote-compact provider
may still call `/responses/compact` under the existing strategy before fallback;
there is no blanket no-extra-call guarantee. This stage introduces neither a summary
model nor a retrieval engine and writes no session/profile state.

## 8. Error matching and retry

Two terminal failures are absorbed, and both only while the step has produced no
visible output.

**Turn cap.** `finish.reason.kind === 'error'` whose failure code or message names
`session_turn_limit_exceeded`, `reached N model turns`, or `已回复 N 轮`. The plugin
tries one forced deeper fold using the same tool/replay safety checks; full reset is
allowed. An unsafe plan returns `null` with a warning and leaves the failure intact.

**Flaky upstream.** The harness's own retry policy covers `TRANSPORT`, `SERVER`,
`TIMEOUT`, `RATE_LIMIT` and `EMPTY_RESPONSE`, but a pi-ai stream failure is classified
`PI_AI_ERROR` with gateway text such as `upstream_error: Upstream request failed` or
`upstream_stream_read_error: Upstream response stream was interrupted`. That code is
outside the retry set, so the turn dies.

Recovery hooks **`agent/request-finish`**, not the stream. The loop dispatches that
waterfall after every finished attempt; a failed attempt carries `reason.kind`
`error` or `aborted` with the failure at `reason.failure`, and a listener returning
`{ kind: 'retry' }` makes the loop re-run the step with a **fresh attempt** — fresh
block indices and a fresh assistant accumulator. That matters: `BlockAssembler`
accumulates by `index`, `block-start` on an existing index is a no-op, and deltas
after `block-end` are dropped, so replaying inside `llm/stream` could silently
discard the retried answer or fold it into the failed attempt's block. The built-in
`dsh-llm-retry` recovers through the same event.

For a selected provider the plugin recognises those failures and returns
`{ kind: 'retry' }` after an exponential backoff: `upstreamRetryDelayMs` (1000 ms)
first, doubling, capped by `upstreamRetryMaxDelayMs` (8000 ms), jittered ±15%. The
budget is tracked per `(session, turn, step)` and bounded by `upstreamRetries` (3);
once spent, `next()` delegates and the turn fails as before. The wait observes the
turn's abort signal.

Matching: `PI_AI_ERROR` counts as transient unless the message names a deterministic
defect (`malformed`, `invalid argument`, `unsupported`, `not supported`, `tool
arguments`, `schema`); other codes must also carry an upstream marker (`upstream_error`,
`stream was interrupted`, `bad gateway`, `service unavailable`, `connection reset`,
`socket hang up`, `econnreset`, `premature close`) and be `''`, `SERVER` or `TRANSPORT`.

Both paths differ in mechanism: the turn cap is re-issued inside `llm/stream` (no
visible output can exist at that point) with the `dsh.turn-limit-flatten.applied` marker;
the upstream failure lets the loop start a fresh attempt and only contributes the
decision and the backoff. Both re-resolve the provider route, because DSH has no public
"reuse the prepared adapter registration, send different messages" API; the plugin uses
none of the private ones and accepts the narrow race where a hot-swapped route could
select another adapter between two dispatches.

## 9. Provider selection

The plugin contains no provider name:

- `providers: []` (default or empty) → inactive, with one explanatory log line;
- `providers: ["<id>"]` → that provider only;
- `providers: ["*"]` → every provider.

`compactProviders` then names a subset of the selected ids for the wire path:
`[]` folds everything, `["<id>"]` compacts that one and folds the rest, `["*"]` runs
every selected provider through `/responses/compact`. An id missing from `providers`
has no effect, because the listener rejects the request before a mode is chosen.

The bundle's own `cordis.patch.yml` ships the empty selection; users declare the real
selection in their own configuration layer. Because such an override replaces the whole
`config`, omitted fields fall back to the schema defaults.

### 9.1 Settings block

The Plugins page never generates a form for a third-party bundle, so a bundle has to
render its own configuration through a slot. This plugin has one purpose and one row,
so it registers **`plugins.bundle.config` only**, keyed by the package name: the form
sits directly on the bundle page, and no per-row "configure" control appears beside it
to duplicate the same settings.

The page owner draws the header, the switch, the `meta.description` paragraph, the
`meta.detail` document, the component list and the source section. The component
therefore renders **no title and no introduction** and starts at the provider
selection. `meta.detail` names a document holding exactly one image, so the bundle page
shows a picture instead of expanding the long README:

- The Host registers `GET /api/dsh-turn-limit-flatten/providers`, returning
  `ctx.llm.listProviders()` as `{id, name}` entries.
- The directory is read once when the block mounts. **Available providers** carries
  an icon-only re-read button (tooltip and `aria-label` from the locale) that bumps a
  revision counter, so the `useEffect` re-runs on demand and nothing refreshes on a
  timer. A re-read keeps the previous entries on screen — the status becomes
  `refreshing` rather than `loading` — so the columns do not flash empty; a failed
  re-read keeps them and adds the failure note.
- A bundle-config entry receives no form, so the component reads the entry's shared
  form from the `configForms` service and follows it live; a `form` prop, when the
  owner does supply one, takes precedence.
- Two columns: **Available providers** and **Folded set**. Rows are draggable, and
  dropping one into a column adds or removes it; every row also has an Add/Remove
  button, so drag-and-drop stays an enhancement.
- An **Every provider** switch writes `*`; an "additional provider ids" field covers
  routes the directory does not know yet.
- Each row in **Folded set** carries a **Remote compact** checkbox, which writes
  `{ op: 'set', path: ['compactProviders'], value: [...] }` as soon as it is toggled —
  independently of the **Save** that writes `providers`. With the wildcard switch on,
  a single switch writes `compactProviders: ["*"]`, and the per-row boxes render
  checked and disabled.
- Saving writes one atomic `{ op: 'set', path: ['providers'], value: [...] }`; once
  configured, **Restore defaults** (`unset`) returns to the composition layer.
- Switching the row off takes the route with it (404). The component treats that as a
  state, not a failure: it says the row is not running and offers **Read again**.
- An empty selection shows an inline warning that the plugin stays inactive.

## 10. Resources and lifecycle

- No per-session map and no timers: every call recomputes the plan, and its arrays and
  strings are short-lived. The remote-compact path adds two bounded process-wide
  caches — an LRU of at most 64 compacted prefixes, and an in-flight map that holds
  only the calls it currently deduplicates.
- The `llm/stream` and `agent/request-finish` listeners are owned by the plugin context
  and released on unload; the `fetch` wrapper lives in a `ctx.effect` and restores the
  previous function on dispose.
- The wrapper costs one `AsyncLocalStorage` lookup per call and parses the body once
  per request it intercepts, so the added cost scales with request size, not with
  session length; unrelated traffic only pays the lookup.
- Cost is about O(messages + archived characters): `maxFlatChars` bounds the archive,
  but scanning the original history still grows with the session. A compacted prefix
  makes the model-side prompt shorter than the archived equivalent without bounding
  the plugin's own scan.
- `tracePath` is off by default. When set, each fold or compaction appends one
  statistics line (including `sent`/`before` request-shape metrics for calibrating a
  gateway's counting rule, or the run and item counts for a compacted prefix) and the
  file is not rotated. Folding also reports `boundaryReason`, `continuationAdded`,
  `omittedImages` and `warnings`; diagnostics contain no transcript body. A failed
  compaction writes its own line with `trigger: 'compact-failed'` and the error text:
  without it, a gateway that does not serve `/responses/compact` looks exactly like a
  session that never reached the threshold, because both leave the original request
  in place.
