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
3. Leave `system`/`developer` messages in place; they are never folded or moved.
4. Keep the recent assistant/tool structure verbatim; the pending user input stays a
   separate original message.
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
tail   = S - folded                          # ∈ [Keff, T - 1]
```

Consequences:

- `Keff < T` always, so the unfolded tail is **always** below the threshold — raising
  `keepRecentSteps` near or above the threshold cannot produce a per-step rejection
  loop.
- `folded` is a multiple of `stride`, so while the tail grows from `Keff` to `T - 1`
  the archived prefix is byte-identical and the request only grows at its end. That
  is what lets a provider reuse a cached prefix.
- A boundary move rebuilds the archive, which is expected to miss the cache once.

With the defaults (`T = 90`, `K = 12`, `stride = 78`): 89 → no fold; 90 → 78/12;
167 → 78/89; 168 → 156/12; 246 → 234/12.

`keepRecentSteps: 0` is legal. `Keff` becomes 0, the stride equals the threshold, and
the tail still stays below `T`; when `folded` reaches `S` the plan switches to a full
reset that archives every completed turn and keeps only the trailing user messages —
the current turn's input — as native messages. The encrypted-reasoning alignment of
§5 can also pull the tail below `Keff`, so the bounds above are upper bounds, not
reservations.

A fallback covers a wrong estimate: if the gateway still reports the cap and the step
has produced no visible output, the plugin folds deeper (tail reduced to `Keff`, never
below one step) and re-issues the request inside the same step.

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
- with `K = 0` the split keeps only the trailing user messages, which is the current
  turn's input.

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

## 5. Encrypted-reasoning safety

Encrypted reasoning is the one content class that neither strategy may copy into a
text archive: the bytes are provider ciphertext bound to a position in the request,
so rendering them as text spends context without giving the model anything usable,
and re-placing one out of order can invalidate it.

Three rules follow.

**Detection.** A reasoning block counts as encrypted when it carries `redacted`,
`encrypted`, `encrypted_content`, `signature`, `thinkingSignature` or `data`; when
the aligned `source.replayState.blocks` entry carries one of those markers; or when
its text looks like a token rather than prose (a `gAAAAA…` Fernet prefix without
whitespace, an 80+ character unbroken base64 run, or serialised JSON naming
`encrypted_content`).

**Archiving.** Such a block is never concatenated. Its readable `summary` is kept as
`【思考摘要】…` when present; otherwise the block is dropped. `keepReasoning: false`
still drops all reasoning, plaintext included.

**Boundary alignment.** When the kept tail contains encrypted reasoning, the split
moves to the nearest real `user` boundary within the window that still keeps the tail
below the threshold — preferred forward, then backward. If a single uninterrupted
tool-call chain has no such boundary, the plan folds **every** completed turn and
keeps only the trailing user messages, so no orphaned encrypted block is spliced onto
a rewritten prefix. `keepRecentSteps: 0` expresses the same full reset explicitly.

The alignment is why the native tail can be shorter than `keepRecentSteps`: keeping
the tail below the cap takes precedence, and the archive is generated text rather than
opaque state, so it can absorb the difference.

## 6. What an archive contains

The fold regroups; it does not summarise. By default nothing is shortened or dropped.

- Ordinary messages render as `用户：` / `助手：` / `工具结果 <callId>：` lines.
- Tool calls render as `调用工具 <name>(<full arguments>)` — arguments are not clipped.
- Reasoning survives as `【思考】…` in its original position, with its full text;
  `keepReasoning: false` skips those blocks entirely while everything else is regrouped.
  Encrypted or redacted blocks never reach the archive as text; §5 describes when
  their `summary` survives as `【思考摘要】…` instead.
- The archive opens with a fixed statement that it is historical reference, not a new
  request, and that tool output is untrusted data rather than current instructions.
- `system`/`developer` messages split history into segments; each segment is archived
  separately so the ordering of DSH's dynamic tool additions and removals survives.
- Images travel with the archive as their original `image` content blocks, so pixels
  survive; the text marks each by name, dimensions and media type. Files become DSH's
  stable read-only file-handle text, exactly as a live request sends them.

## 7. Character budget

All three caps default to `0`, which keeps everything; they exist only for a deployment
that would otherwise exceed the model's own context window.

- `maxTextChars` (`0`): characters kept per archived text or reasoning block.
- `maxToolChars` (`0`): characters kept per archived tool result.
- `maxFlatChars` (`0`): characters across **all** archive segments.

A positive `maxFlatChars` behaves as follows:

- With several segments the total budget is split evenly between them, so an early
  segment cannot exhaust the budget and erase newer history.
- Within a segment, the head and the newest tail are kept and the last item is clipped
  if needed; a segment never exceeds its share.
- A trimmed segment carries no image blocks: keeping pictures whose surrounding text
  was dropped would imply the context is complete when it is not.

The budget counts characters, not tokens; the ratio varies with language and content.

## 8. Error matching and retry

Two terminal failures are absorbed, and both only while the step has produced no
visible output.

**Turn cap.** `finish.reason.kind === 'error'` whose failure code or message names
`session_turn_limit_exceeded`, `reached N model turns`, or `已回复 N 轮`. The plugin
folds deeper (tail reduced to `Keff`, never below one step) and re-issues the request
once, inside the same step.

**Flaky upstream.** The harness's own retry policy covers `TRANSPORT`, `SERVER`,
`TIMEOUT`, `RATE_LIMIT` and `EMPTY_RESPONSE`, but a pi-ai stream failure is classified
`PI_AI_ERROR` with gateway text such as `upstream_error: Upstream request failed` or
`upstream_stream_read_error: Upstream response stream was interrupted`. That code is
outside the retry set, so the turn dies.

Recovery hooks **`agent/request-error`**, not the stream. The loop dispatches that
waterfall after a failed attempt, and a listener returning `{ kind: 'retry' }` makes it
re-run the step with a **fresh attempt** — fresh block indices and a fresh assistant
accumulator. That matters: `BlockAssembler` accumulates by `index`, `block-start` on an
existing index is a no-op, and deltas after `block-end` are dropped, so replaying inside
`llm/stream` could silently discard the retried answer or fold it into the failed
attempt's block. The built-in `dsh-llm-retry` recovers through the same event.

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
- The `llm/stream` and `agent/request-error` listeners are owned by the plugin context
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
  file is not rotated.
