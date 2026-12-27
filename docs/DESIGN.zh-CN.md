# 设计说明：轮数上限的折叠与远程 compact

本文说明插件的作用目标、两条请求变换路径的算法与实现取舍。使用与配置见 [README](../README.zh.md)。

## 1. 要解决的问题

部分 OpenAI Responses 兼容网关按**单次请求载荷中的模型输出**计会话轮数。参考网关在请求达到 100 个模型输出片段时返回 `session_turn_limit_exceeded`，随后即使只新增一条用户提问，请求仍携带完整历史而继续被拒。

2026-11-28 对参考网关的探针确定了设计所依赖的三条性质：

- 计数来自请求载荷，而非服务端会话状态：全新的 `prompt_cache_key` 与已阻塞会话的 key 被同样拒绝；而当模型轮数被折叠之后，原本已阻塞的 key 又能通过。
- 每个**模型输出段**计一次：某一步的 assistant 消息连同该步的全部工具调用只算一次（20 步 × 5 组工具调用可通过），而被工具结果隔开的工具调用会再计一次。
- 仅把 assistant 消息降级为 user 消息并不足够：只要该步的 `function_call` 项仍在，就仍会被计数；工具调用与工具结果都必须渲染为纯文本。

插件在**不改动会话日志、不改动界面历史**的前提下，只改写发往指定 provider 的请求视图，并有两种实现：把较早轮次整理成历史归档文本、最近一段保留 DSH 原生的 assistant、工具调用与工具结果结构；或者请网关自身的 `/responses/compact` 端点用其不透明的 `compaction` 项替换较早内容。两者都不迁移会话存储、不压缩 DSH 自身记录，也不永久改变历史角色。

## 2. 变换位置与纯函数

插件注册在 Host 的 `llm/stream` waterfall 上，对完整请求的 `messages` 计算一个**纯变换计划**：

1. 统计请求中的 assistant 消息数，作为提供方轮数的保守代理。
2. 达到折叠边界时选取历史前缀，把其中的 `user`/`assistant`/`tool` 消息渲染为一条或多条用户文本归档。
3. `system`/`developer` 与 `source.kind: 'compact-checkpoint'` 消息均原位、原对象保留，不参与归档字符预算。
4. 原生 assistant/tool 尾部只从调用 ID 闭合的边界开始。当前请求输入保持原消息；全量重置且尾部无此输入时，最后一批显式人类输入原位保留，并补中性继续说明。
5. 只把变换后的对象交给 LLM 服务：不向会话日志追加“折叠结果”，下一步仍从真实日志重建、再由同一纯函数重新生成视图。

因此折叠是**请求级派生视图**，不是持久状态：重启、续接、分叉都不会读到被改写的历史。

### 2.1 第二个变换点：线上请求

远程 compact 无法表达为对 `messages` 数组的重写：端点返回的是 provider 专有的不透明项，承载它们的载体是 HTTP 请求体，而非 DSH 的 `Message[]`。因此这条路径在更低一层完成：

- `apply` 在 `ctx.effect` 中一次性包装 `globalThis.fetch`，插件卸载或该 effect 释放时恢复原有函数。
- 对启用远程 compact 的 provider，`llm/stream` 监听器在 `AsyncLocalStorage.run({ provider, model, sessionId, settings }, …)` 中启动 `next` 及其后续每次 `iterator.next()`。适配器自身发起的 `fetch` 因此继承该存储，而适配器完全不需要知道本插件的存在；流式体在后续拉取时仍处于同一上下文。
- 包装函数读取该存储：没有存储、或 provider 不在 `compactProviders` 中时，直接调用底层 `fetch`；其他端点、其他方法、非 JSON 请求体以及不含 `input` 数组的请求同样透传。
- 它自身发起的 `/responses/compact` 调用带有一个以 Symbol 为键的标记，包装函数优先检查该标记，故不会二次进入拦截。

正是这个上下文让一个进程级钩子保持窄作用域：插件不会查看并非由它发起的流量，其他 provider 的在途请求也不受影响。

## 3. 量化边界

设 `T = flattenAtSteps`、`K = keepRecentSteps`、`S` 为请求中的 assistant 消息数：

```text
Keff   = min(K, T - 1)
stride = T - Keff
reach  = S - Keff
folded = floor(reach / stride) * stride      # S < T 时为 0
tail   = S - folded                          # 初始目标 ∈ [Keff, T - 1]
```

这只是初始目标，不能据此直接切开交互：

- `Keff < T` 使算术目标低于阈值；安全对齐后的成功原生尾部也必须保持低于阈值。
- 普通安全边界不变时，量化使归档前缀保持稳定，为提供方复用缓存提供机会。工具/回放对齐与全量重置可能改变前缀；长加密工具链甚至可能每步重建归档。缓存命中和计费需要提供方证据。
- 边界移动会改变归档。`keepRecentSteps` 是目标，不是保留下限；安全对齐后尾部可更短或更长。

无需对齐时，默认 `T=90`、`K=12`（`stride=78`）给出：89→不折叠；90→78/12；167→78/89；168→156/12；246→234/12。

计划器首先按 call ID 验证工具历史。平行调用、乱序结果及跨 assistant 延迟结果，都要等匹配结果到达后才闭合；所有原生切分处必须没有 open ID。调用 ID 缺失、未闭合 ID 重复或结果孤立时，返回 `null` 并警告，stream 透传原请求，不修复历史或虚构工具结果。闭合要求针对切分处，全部位于保留原生尾部内的未完成调用仍可原样保留。

合法历史中选择仍让尾部低于阈值的最近安全边界，等距时优先折叠更多。回放敏感尾部还要求输入边界（§5）。找不到合法候选则尝试全量重置；重置处仍未闭合时同样警告并返回 `null`。

`keepRecentSteps: 0` 允许量化边界处没有原生 assistant 尾部，并非每次请求都重置；边界间尾部仍可增长（例如 `S=5, T=4` 可折叠 4、保留 1），回放敏感工具链可因安全对齐更早重置。选中全量重置时，归档已完成轮次，尾部请求输入及其间受保护上下文保持原生。尾部没有请求输入时，最后一批显式 `source.kind: 'user'` 消息作为原对象保留在原位置，不参与归档预算，并在末尾追加中性继续说明，要求依据保留输入、检查点和历史继续，不推断任务状态或重新发起已完成工具操作。无 source 输入只参与切分/尾部判断，不被提升为显式人类任务批次；尾部已有请求输入时不追加说明。

另有兜底：网关在可见输出之前报告轮数上限时，强制计划以更深折叠为目标，同一步内重发一次，仍遵守 ID 和回放检查，必要时全量重置。

## 4. 远程 compact 的线上改写

`compact.js` 把 §3 的算术套用到线上请求体，而不是 DSH 消息上。

**计数。** 连续的 `reasoning` 项、`assistant` 消息与 `*_call` 形式的工具调用构成一个模型输出段，其间的工具结果归属该段。这与探针得到的计数规则一致，也是边界以“段”而非单条消息为单位的原因。

**边界。** 沿用 `T = flattenAtSteps`、`K = keepRecentSteps` 的 `stride`/`reach`/`compactedRuns` 算术，只把 assistant 消息索引换成段起点。另有两条对齐规则保证尾部合法：

- 位于首个保留段之前、紧随其前的 user 消息并入尾部，使保留的模型链保留其触发提问原文；
- `K = 0` 且量化计划已覆盖全部模型输出段时，只保留尾部 user 输入；边界间仍可保留增长中的模型尾部。

**调用。** 前缀发往与原请求同源、同路径前缀、同查询串的 `POST …/responses/compact`。发送前移除 `configuration_update` 项（端点会拒绝这类项），并在返回项之后补回最新的 `reasoning`/`text` 更新。复制的请求头中去掉 `content-length`、`transfer-encoding`、`host` 与 `connection`，其余（含鉴权头）原样转发。

**响应。** 返回的 `output` 数组替换被 compact 的前缀，尾部（含 `encrypted_content`）原样追加。`output` 非数组或为空视为失败，而不是空压缩结果。

**缓存。** 缓存键是 `[url, model, instructions, prefix]` 的 SHA-256，恰好在边界稳定期间保持不变。缓存为上限 64 项的 LRU；并发相同的请求通过 in-flight 表共用一次调用。命中缓存省去一次往返，边界移动产生一次 compact 调用。

**失败路径。** 主动 compact 抛错时记一行警告并发送原始请求；阈值以下仍被拒时，按强制计划（把保留数压到上限）重发一次；强制 compact 也失败时，重建并返回网关的原始错误。未被识别为轮数上限失败的响应原样重建，调用方看到的是网关的错误，而不是被代理过的响应体。

**折叠回落。** 启用了远程 compact 的 provider 仍需面对不实现该端点的网关：每次失败都会保留原始请求，如果没有第二道防线，该 provider 的保护程度与从未选中它完全相同。因此 `streamWithCompactFallback` 接管该 provider 的流：当一次尝试以轮数上限错误结束且尚未流出可见内容时，经 `retryFolded` 折叠该请求，§3 安全检查得到计划时才在同一步内重发一次。线上改写仍优先，以保留网关不透明项；不安全折叠被拒时保留原失败。

## 5. 推理与原生回放安全

不透明推理不能成为有用的归档正文，provider 状态不得直接粘贴进用户归档；签名明文则仍是可读原文。

**识别。** `redacted`、`encrypted`、`encrypted_content`、`encryptedContent`、`redacted_thinking` 与不透明 `data`，以及对齐 replay metadata 中的这些标记，用于识别不透明状态。密文形态检测仍作为保守后备（`gAAAAA…`、长连续 base64 类令牌、含 `encrypted_content` 的 JSON）；单独的 `signature` 或 `thinkingSignature` 不再作为密文证据。

**归档。** 不透明/脱敏/密文块仅在有可读 `summary` 时保留 `【思考摘要】…`；可读推理（含签名明文）以 `【思考】…` 保留。`keepReasoning: false` 仍跳过全部推理；原生摘要请求也不改变这一开关。

**原生边界。** 不透明推理与签名都使尾部具有回放敏感性，工具闭合边界还必须落在请求用户输入：`role: 'user'` 且显式 `source.kind: 'user'`，或合法无 source `RequestUserInput`。无 source 请求可作合法边界，但不能证明真人身份。已知 producer 上下文不是人类任务输入，不能建立该边界。输入与 assistant 之间可有 producer 上下文或受保护消息，搜索不会改变它们的顺序。没有合法且低于阈值的尾部时，按 §3 全量重置。

## 6. 归档内容的组织

折叠按原消息重新打组，不生成摘要。零字符预算时按 `keepReasoning` 保留支持类型的可读内容；原生角色与不透明状态不构成绝对无损表示。

- 普通消息按来源渲染为 `用户：` / `助手：` / `工具结果 <callId>：`；producer 的 user-role 消息标明上下文及其来源。
- 工具调用渲染为 `调用工具 <name>(<完整参数>) [调用 ID：<id>]`，结果写入同一 ID；调用参数不做单项截断。
- 推理按 §5 处理，在源内容块的位置保留。
- 头部说明历史引用、工具结果不可信及省略/截断会标记；不再声称裁剪后仍有全文或全部原图。
- `system`/`developer`、所有 `source.kind: 'compact-checkpoint'` 消息及显式保护的当前输入把归档切成多段。它们均原位、原对象保留，不占归档字符预算。
- 归档 `content` 按源顺序交错 text 与原始 image 块；图像有稳定编号及可用名称、尺寸、媒体类型。原始图片引用与 `offloaded` 状态不变，已卸载像素不重新发送；文件走 DSH 稳定只读文件句柄投影。
- 未支持内容类型留下显式 marker 并产生 warning，不再静默消失。

## 7. 字符预算与原生摘要请求

三个上限默认全部为 `0`，不按字符裁剪支持类型的可读内容，但仍遵守推理开关与不透明状态规则。

- `maxTextChars`（默认 `0`）：单条归档文本或推理块上限。
- `maxToolChars`（默认 `0`）：单条归档工具结果文本块上限。
- `maxFlatChars`（默认 `0`）：**所有归档段的文本字符**总预算。

正 `maxFlatChars` 在归档段间平均分配，各段预留统一省略提示并选择段首/近期尾部单元。含图原消息在该总预算下不可分割：完整保留渲染后的图文单元，或整条省略；纯文本单元可截断。仅被省略单元的图片会消失，保留的图片说明仍与原图配对。极小预算可能只能放部分提示，甚至放不下完整提示；warnings 与 `omittedImages` 使这一情况可观察，不声称归档完整。

预算只计**归档文本字符**，不计 token、图片或整份请求；原生尾部、受保护的 checkpoint/system/developer、保留的人类任务输入与固定继续说明均不在其中。保留的含图单元仍可能先受正数单项文本上限裁剪，总预算下的图文原子性不代表关闭了这两个独立上限。

DSH 原生摘要请求（`purpose: 'compaction'`）仍按 provider 选择分流。走折叠路径时，`stream.js` 强制 `maxTextChars`、`maxToolChars`、`maxFlatChars` 为 `0`，防止本插件字符预算先删掉持久摘要的来源；`keepReasoning` 不变，不透明/未知内容仍遵守上述规则。末尾无 source 摘要指令保持为最后的原消息对象，并抑制全量重置继续说明。远程 compact provider 仍可能在回落之前按既有策略调用 `/responses/compact`，不能笼统承诺无额外调用。本阶段不新增摘要模型或检索引擎，不写 session/profile 状态。

## 8. 错误识别与重试

插件识别两类终止性错误，且都只在**尚无可见输出**时重试：

**一、轮数上限。** `finish.reason.kind === 'error'`，且失败码或消息匹配 `session_turn_limit_exceeded`、`reached N model turns`、`已回复 N 轮` 等模式。尝试一次强制深折叠，仍遵守工具/回放安全检查，允许全量重置；不安全计划返回 `null`、警告并保留原失败。

**二、上游抖动。** DSH 的重试策略只覆盖 `TRANSPORT`、`SERVER`、`TIMEOUT`、`RATE_LIMIT`、`EMPTY_RESPONSE`；pi-ai 的流式失败会被归类为 `PI_AI_ERROR`，消息形如 `upstream_error: Upstream request failed`、`upstream_stream_read_error: Upstream response stream was interrupted`，该错误码不在上述集合里，于是本轮直接失败。

恢复点选在 **`agent/request-finish`** 而不是 `llm/stream`。loop 在每次尝试结束后都会派发这个瀑布；失败尝试的 `reason.kind` 为 `error` 或 `aborted`，失败信息位于 `reason.failure`；监听器返回 `{ kind: 'retry' }` 即以**全新 attempt** 重跑该 step——块索引与 assistant 装配都是新的。这一点是必需的：`BlockAssembler` 按 `index` 累积，`block-start` 对已存在的索引是空操作，`block-end` 之后的 delta 会被丢弃，因此若在 `llm/stream` 内部重发，重试产生的答案可能被静默丢弃或被折进上一次的块里。内置的 `dsh-llm-retry` 正是用同一事件做恢复的。

插件对选中的 provider 识别这类失败并返回 `{ kind: 'retry' }`，等待按指数退避：首次 `upstreamRetryDelayMs`（默认 1000 ms），逐次翻倍，单次不超过 `upstreamRetryMaxDelayMs`（默认 8000 ms），带 ±15% 抖动。预算按 `(会话, turn, step)` 记录，`upstreamRetries`（默认 3）用尽后交回 `next()`，由 loop 结束该轮；等待期间监听 `signal`，取消则立即放弃。

识别规则：`PI_AI_ERROR` 默认视为可恢复，除非消息命中 `malformed`、`invalid argument`、`unsupported`、`not supported`、`tool arguments`、`schema` 等确定性缺陷；其他错误码必须同时命中上游特征（`upstream_error`、`stream was interrupted`、`bad gateway`、`service unavailable`、`connection reset`、`socket hang up`、`econnreset`、`premature close` 等）且属于 `''`/`SERVER`/`TRANSPORT`。

两条路径的差别：轮数上限的重发在 `llm/stream` 内部完成（此时必然尚未流出可见内容），通过 `ctx.llm.stream()` 重新进入服务并用 `Symbol.for('dsh.turn-limit-flatten.applied')` 防止二次折叠；上游抖动则交给 loop 的全新 attempt，插件只做判定与退避。两者都会重新解析 provider 路由——DSH 公开 API 没有“复用已 prepared 的 adapter registration、只替换 messages 再发一次”的入口，因此本插件不使用私有 API，并接受“路由恰在两次 dispatch 间被热替换时可能换 adapter”的残余竞态。

## 9. Provider 选择

插件不含任何 provider 名称：

- `providers: []`（缺省或空）→ 不生效，首次请求记一条提示日志；
- `providers: ["<id>"]` → 仅该 provider；
- `providers: ["*"]` → 全部。

`compactProviders` 从上述已选 id 中再指定走线上路径的子集：`[]` 表示全部折叠，`["<id>"]` 表示该 id 走 compact、其余折叠，`["*"]` 表示所有已选 provider 都走 `/responses/compact`。若某个 id 未出现在 `providers` 中，该条目不产生效果——监听器在选定模式之前就已放行该 provider 的请求。

bundle 自带的 `cordis.patch.yml` 只写空选择；使用者在自己的配置层声明实际选择。由于该层覆盖会替换整段 `config`，未写字段回落为 schema 默认值。

### 9.1 选择界面

Plugins 页不会为第三方 bundle 自动生成配置表单，配置只能由插件自己的 Client 端通过槽位渲染。本插件是单一用途、单行 bundle，因此**只注册 `plugins.bundle.config`**，键为包名：表单直接铺在 bundle 页上，不会在组件行上再多出一个"配置"按钮，同一份设置也不会出现两次。

页面结构由宿主负责：图标、标题、开关、`meta.description` 描述段、`meta.detail` 指定的详情文档、组件列表与来源信息都由宿主渲染。因此组件**不画标题、不写导语**，直接从 provider 选择开始。`locale/*.json` 里的 `meta.detail` 指向只有一行图片的文档，避免在 bundle 页展开长 README：

- Host 端注册 `GET /api/dsh-turn-limit-flatten/providers`，返回 `ctx.llm.listProviders()` 的 `{id, name}` 列表。
- 该目录只在组件挂载时读取一次。**可用的提供方**一侧带一个纯图标的重读按钮（tooltip 与 `aria-label` 取自语言包），按下后递增 revision，使 `useEffect` 重新执行，不做任何定时刷新。重读期间保留上一次的条目——状态为 `refreshing` 而非 `loading`——因此两列不会闪成空白；重读失败时同样保留既有条目，并在下方补充失败说明。
- bundle 页不向该槽位传配置表单，组件从 `configForms` 服务按行 id 读取同一份设置并实时跟随；若宿主确实传了 `form`，则优先使用传入的那份。
- 卡片渲染两列：左侧"可用的提供方"，右侧"折叠集合"。provider 行可拖拽，落入目标列即添加或移除；每行同时有"添加/移除"按钮，拖拽只是增强。
- 另有**所有提供方**开关（写入 `*`）与"额外 provider id"文本框，用于尚未注册的路由。
- **折叠集合**中的每一行带一个**远程 compact** 复选框，切换即写入 `{ op: 'set', path: ['compactProviders'], value: [...] }`，与写入 `providers` 的**保存**相互独立。开启**所有提供方**时，其下方开关写入 `compactProviders: ["*"]`，此时各行复选框渲染为已勾选且不可编辑。
- 保存时以一次原子写入 `{ op: 'set', path: ['providers'], value: [...] }` 提交，已配置时提供"恢复默认"以便 `unset` 回落到组合层。
- 该行被单独停用时，路由随之消失并返回 404：组件把它当作状态而非故障，提示"组件未运行，请在下方开启后重读"并提供**重新读取**按钮。
- 未选择任何 provider 时卡片就地提示"插件不会生效"，避免静默失效。

## 10. 资源与生命周期

- 无 per-session Map、无定时器；每次调用按当前请求重算计划，中间数组与字符串都是短生命周期对象。远程 compact 路径另有两个有界的进程级缓存：上限 64 项的 compact 前缀 LRU，以及只保存当前正在去重的调用的 in-flight 表。
- 上游恢复的预算表按 `(会话, turn, step)` 记录，最多保留 256 项（超限丢弃最早的一项），因此长时间运行也不会无界增长；等待用 `setTimeout`，取消时立即清除。
- `llm/stream` 与 `agent/request-finish` 两个监听都注册在插件 Context 上，随插件卸载释放；`fetch` 包装位于 `ctx.effect` 中，释放时恢复原函数。
- 包装函数的每次调用只多一次 `AsyncLocalStorage` 查表，并对被拦截的请求解析一次请求体，故增量开销与请求体大小成正比、与会话长度无关；无关流量只承担这次查表。
- 复杂度约为 O(消息数 + 归档字符数)：`maxFlatChars` 约束归档输出，但扫描原始历史仍随会话增长。compact 后的前缀能缩短模型侧输入，却不改变插件自身的扫描成本。
- `tracePath` 默认关闭；开启时每次折叠或 compact 追加一行统计（折叠含 `sent`/`before` 请求规模，用于校准网关计数；compact 含段数与项数），不做轮转。折叠还报告 `boundaryReason`、`continuationAdded`、`omittedImages`、`warnings`，诊断不含正文。compact 失败单独记录 `trigger: 'compact-failed'` 与错误文本，否则网关不提供 `/responses/compact` 与「会话尚未达到阈值」都表现为原请求不变。
