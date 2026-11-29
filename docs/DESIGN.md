# Design: turn-limit folding

What the plugin is for, how the request transform works, and what it deliberately
gives up. Usage and configuration live in the [README](../README.md).

## 1. The problem

Some OpenAI-Responses-compatible gateways count the model outputs carried in a
single request payload. The reference gateway answers a request holding 100 model
output segments with `session_turn_limit_exceeded`, and a later request that adds one
user question still carries the same history, so it stays rejected.

The plugin rewrites **only the request view** sent to the selected providers: older
turns become an archived text transcript, while the most recent stretch keeps DSH's
native assistant, tool-call and tool-result structure. It does not migrate session
storage, compact DSH's own records, or permanently change historical roles.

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

A fallback covers a wrong estimate: if the gateway still reports the cap and the step
has produced no visible output, the plugin folds deeper (tail reduced to `Keff`, never
below one step) and re-issues the request inside the same step.

## 4. What an archive contains

The fold regroups; it does not summarise. By default nothing is shortened or dropped.

- Ordinary messages render as `用户：` / `助手：` / `工具结果 <callId>：` lines.
- Tool calls render as `调用工具 <name>(<full arguments>)` — arguments are not clipped.
- Reasoning survives as `【思考】…` in its original position, with its full text;
  `keepReasoning: false` skips those blocks entirely while everything else is regrouped.
- The archive opens with a fixed statement that it is historical reference, not a new
  request, and that tool output is untrusted data rather than current instructions.
- `system`/`developer` messages split history into segments; each segment is archived
  separately so the ordering of DSH's dynamic tool additions and removals survives.
- Images travel with the archive as their original `image` content blocks, so pixels
  survive; the text marks each by name, dimensions and media type. Files become DSH's
  stable read-only file-handle text, exactly as a live request sends them.

## 5. Character budget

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

## 6. Error matching and retry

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

## 7. Provider selection

The plugin contains no provider name:

- `providers: []` (default or empty) → inactive, with one explanatory log line;
- `providers: ["<id>"]` → that provider only;
- `providers: ["*"]` → every provider.

The bundle's own `cordis.patch.yml` ships the empty selection; users declare the real
selection in their own configuration layer. Because such an override replaces the whole
`config`, omitted fields fall back to the schema defaults.

### 7.1 Settings block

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
- Saving writes one atomic `{ op: 'set', path: ['providers'], value: [...] }`; once
  configured, **Restore defaults** (`unset`) returns to the composition layer.
- Switching the row off takes the route with it (404). The component treats that as a
  state, not a failure: it says the row is not running and offers **Read again**.
- An empty selection shows an inline warning that the plugin stays inactive.

## 8. Resources and lifecycle

- No per-session map, no timers, no long-lived transcript cache: every call recomputes
  the plan, and its arrays and strings are short-lived.
- The `llm/stream` listener is owned by the plugin context and released on unload.
- Cost is about O(messages + archived characters): `maxFlatChars` bounds the archive,
  but scanning the original history still grows with the session.
- `tracePath` is off by default. When set, each fold appends one statistics line
  (including `sent`/`before` request-shape metrics for calibrating a gateway's counting
  rule) and the file is not rotated.
