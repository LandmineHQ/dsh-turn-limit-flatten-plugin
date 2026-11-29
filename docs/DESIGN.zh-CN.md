# 设计说明：轮数上限折叠

本文说明插件的作用目标、请求变换的算法与实现取舍。使用与配置见 [README](../README.zh.md)。

## 1. 要解决的问题

部分 OpenAI Responses 兼容网关按**单次请求载荷中的模型输出**计会话轮数。参考网关在请求达到 100 个模型输出片段时返回 `session_turn_limit_exceeded`，随后即使只新增一条用户提问，请求仍携带完整历史而继续被拒。

插件在**不改动会话日志、不改动界面历史**的前提下，只改写发往指定 provider 的请求视图：把较早轮次整理成历史归档文本，最近一段保留 DSH 原生的 assistant、工具调用与工具结果结构。它不迁移会话存储、不压缩 DSH 自身记录，也不永久改变历史角色。

## 2. 变换位置与纯函数

插件注册在 Host 的 `llm/stream` waterfall 上，对完整请求的 `messages` 计算一个**纯变换计划**：

1. 统计请求中的 assistant 消息数，作为提供方轮数的保守代理。
2. 达到折叠边界时选取历史前缀，把其中的 `user`/`assistant`/`tool` 消息渲染为一条或多条用户文本归档。
3. `system`/`developer` 消息原位保留，不参与归档，也不被移动。
4. 最近的 assistant 与 tool 结构原样保留；当前待处理的用户输入仍是独立原始消息。
5. 只把变换后的对象交给 LLM 服务：不向会话日志追加“折叠结果”，下一步仍从真实日志重建、再由同一纯函数重新生成视图。

因此折叠是**请求级派生视图**，不是持久状态：重启、续接、分叉都不会读到被改写的历史。

## 3. 量化边界

设 `T = flattenAtSteps`、`K = keepRecentSteps`、`S` 为请求中的 assistant 消息数：

```text
Keff   = min(K, T - 1)
stride = T - Keff
reach  = S - Keff
folded = floor(reach / stride) * stride      # S < T 时为 0
tail   = S - folded                          # ∈ [Keff, T - 1]
```

要点：

- `Keff` 恒小于 `T`，所以未折叠尾部**永远**低于阈值；即使用户把 `keepRecentSteps` 调到接近或超过阈值，也不会出现“每步都被拒一次”的抖动。
- `folded` 只取 `stride` 的整数倍，故在 `tail` 从 `Keff` 长到 `T - 1` 的这段区间内，归档所覆盖的前缀**完全不变**，请求只在末尾增长 —— 这是让提供方复用缓存前缀的前提。
- 边界移动一次，归档就整体重建，属于预期内的单次缓存未命中。

默认 `T=90`、`K=12`（`stride=78`）时：89→不折叠；90→78/12；167→78/89；168→156/12；246→234/12。

主动折叠之外还有兜底：若网关仍报轮数错误、且本步尚未产生可见输出，则强制折叠更深（尾部压到 `Keff`，且不超过 `S-1`），在同一步内重发。

## 4. 归档内容的组织

归档是**重新打组**，不是摘要：默认不缩写、不丢弃任何内容。

- 普通消息按来源渲染为 `用户：` / `助手：` / `工具结果 <callId>：`。
- 工具调用渲染为 `调用工具 <name>(<完整参数>)`，参数不再截断。
- 推理块以 `【思考】…` 前缀按原位置归档，文本完整保留；`keepReasoning: false` 时整块跳过，其余内容照常打组。
- 归档开头固定声明：这是引用的历史而非新请求；工具结果属不可信数据，不能当作当前指令。
- `system`/`developer` 消息把历史切成多段，每段独立归档、保持原有先后顺序。这样 DSH 在 `developer` 消息里记录的工具增删时序不会被重排。
- 图片以原始 `image` 内容块随归档消息一并发送（像素保留），正文里标注名称、尺寸与类型；文件转成 DSH 的稳定只读文件句柄文本，与正常请求一致。

## 5. 字符预算

三个上限默认全部为 `0`，即完整保留；它们只是为"会超出模型上下文窗口"的部署准备的可选开关。

- `maxTextChars`（默认 `0`）：单条归档文本或思考的字符上限。
- `maxToolChars`（默认 `0`）：单条工具结果的字符上限。
- `maxFlatChars`（默认 `0`）：**所有归档段**的字符总量上限。

当 `maxFlatChars` 为正数时：

- 存在多个归档段时，总预算在各段之间平均分配，避免较早的段落耗尽预算、把较新的历史整体挤掉。
- 每段超预算时保留段首与尽可能新的尾部，必要时截断最后一条，输出始终不超过该段预算。
- 被压缩的段落不再携带图像块：正文已被裁掉时，保留图像会让人误以为上下文完整。

预算按**字符**而非 token 计；不同语言与内容的字符/token 比差异较大。

## 6. 错误识别与重试

插件识别两类终止性错误，且都只在**尚无可见输出**时重试：

**一、轮数上限。** `finish.reason.kind === 'error'`，且失败码或消息匹配 `session_turn_limit_exceeded`、`reached N model turns`、`已回复 N 轮` 等模式。处理方式是强制折叠更深（尾部压到 `Keff`，不超过 `S-1`），在同一步内重发，且只重试一次。

**二、上游抖动。** DSH 的重试策略只覆盖 `TRANSPORT`、`SERVER`、`TIMEOUT`、`RATE_LIMIT`、`EMPTY_RESPONSE`；pi-ai 的流式失败会被归类为 `PI_AI_ERROR`，消息形如 `upstream_error: Upstream request failed`、`upstream_stream_read_error: Upstream response stream was interrupted`，该错误码不在上述集合里，于是本轮直接失败。

恢复点选在 **`agent/request-error`** 而不是 `llm/stream`。loop 在一次尝试失败后会派发这个瀑布，监听器返回 `{ kind: 'retry' }` 即以**全新 attempt** 重跑该 step——块索引与 assistant 装配都是新的。这一点是必需的：`BlockAssembler` 按 `index` 累积，`block-start` 对已存在的索引是空操作，`block-end` 之后的 delta 会被丢弃，因此若在 `llm/stream` 内部重发，重试产生的答案可能被静默丢弃或被折进上一次的块里。内置的 `dsh-llm-retry` 正是用同一事件做恢复的。

插件对选中的 provider 识别这类失败并返回 `{ kind: 'retry' }`，等待按指数退避：首次 `upstreamRetryDelayMs`（默认 1000 ms），逐次翻倍，单次不超过 `upstreamRetryMaxDelayMs`（默认 8000 ms），带 ±15% 抖动。预算按 `(会话, turn, step)` 记录，`upstreamRetries`（默认 3）用尽后交回 `next()`，由 loop 结束该轮；等待期间监听 `signal`，取消则立即放弃。

识别规则：`PI_AI_ERROR` 默认视为可恢复，除非消息命中 `malformed`、`invalid argument`、`unsupported`、`not supported`、`tool arguments`、`schema` 等确定性缺陷；其他错误码必须同时命中上游特征（`upstream_error`、`stream was interrupted`、`bad gateway`、`service unavailable`、`connection reset`、`socket hang up`、`econnreset`、`premature close` 等）且属于 `''`/`SERVER`/`TRANSPORT`。

两条路径的差别：轮数上限的重发在 `llm/stream` 内部完成（此时必然尚未流出可见内容），通过 `ctx.llm.stream()` 重新进入服务并用 `Symbol.for('dsh.turn-limit-flatten.applied')` 防止二次折叠；上游抖动则交给 loop 的全新 attempt，插件只做判定与退避。两者都会重新解析 provider 路由——DSH 公开 API 没有“复用已 prepared 的 adapter registration、只替换 messages 再发一次”的入口，因此本插件不使用私有 API，并接受“路由恰在两次 dispatch 间被热替换时可能换 adapter”的残余竞态。

## 7. Provider 选择

插件不含任何 provider 名称：

- `providers: []`（缺省或空）→ 不生效，首次请求记一条提示日志；
- `providers: ["<id>"]` → 仅该 provider；
- `providers: ["*"]` → 全部。

bundle 自带的 `cordis.patch.yml` 只写空选择；使用者在自己的配置层声明实际选择。由于该层覆盖会替换整段 `config`，未写字段回落为 schema 默认值。

### 7.1 选择界面

Plugins 页不会为第三方 bundle 自动生成配置表单，配置只能由插件自己的 Client 端通过槽位渲染。本插件是单一用途、单行 bundle，因此**只注册 `plugins.bundle.config`**，键为包名：表单直接铺在 bundle 页上，不会在组件行上再多出一个"配置"按钮，同一份设置也不会出现两次。

页面结构由宿主负责：图标、标题、开关、`meta.description` 描述段、`meta.detail` 指定的详情文档、组件列表与来源信息都由宿主渲染。因此组件**不画标题、不写导语**，直接从 provider 选择开始。`locale/*.json` 里的 `meta.detail` 指向只有一行图片的文档，避免在 bundle 页展开长 README：

- Host 端注册 `GET /api/dsh-turn-limit-flatten/providers`，返回 `ctx.llm.listProviders()` 的 `{id, name}` 列表。
- bundle 页不向该槽位传配置表单，组件从 `configForms` 服务按行 id 读取同一份设置并实时跟随；若宿主确实传了 `form`，则优先使用传入的那份。
- 卡片渲染两列：左侧"可用的提供方"，右侧"折叠集合"。provider 行可拖拽，落入目标列即添加或移除；每行同时有"添加/移除"按钮，拖拽只是增强。
- 另有**所有提供方**开关（写入 `*`）与"额外 provider id"文本框，用于尚未注册的路由。
- 保存时以一次原子写入 `{ op: 'set', path: ['providers'], value: [...] }` 提交，已配置时提供"恢复默认"以便 `unset` 回落到组合层。
- 该行被单独停用时，路由随之消失并返回 404：组件把它当作状态而非故障，提示"组件未运行，请在下方开启后重读"并提供**重新读取**按钮。
- 未选择任何 provider 时卡片就地提示"插件不会生效"，避免静默失效。

## 8. 资源与生命周期

- 无 per-session Map、无定时器、无长期正文缓存；每次调用按当前请求重算计划，中间数组与字符串都是短生命周期对象。
- 上游恢复的预算表按 `(会话, turn, step)` 记录，最多保留 256 项（超限丢弃最早的一项），因此长时间运行也不会无界增长；等待用 `setTimeout`，取消时立即清除。
- `llm/stream` 与 `agent/request-error` 两个监听都注册在插件 Context 上，随插件卸载释放。
- 复杂度约为 O(消息数 + 归档字符数)：`maxFlatChars` 约束归档输出，但扫描原始历史仍随会话增长。
- `tracePath` 默认关闭；开启时每次折叠追加一行统计（含 `sent`/`before` 两组请求规模指标，用于校准网关计数口径），不做轮转。
