# dsh-turn-limit-flatten

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件。

部分模型网关会按**单次请求中携带的模型轮数**计数，达到上限后直接拒绝整段会话：参考网关上第 101 轮会返回 HTTP 400 `session_turn_limit_exceeded`，该轮在模型产生任何输出之前就被终止；而后续请求仍携带同样的历史，于是会话持续被拒。

本插件按 provider 分别采用两种方式把请求保持在阈值以内：

- **远程 compact**（`compactProviders`）：在 HTTP 请求层改写，改为调用网关自身的 `POST /responses/compact`，加密推理与 `compaction` 项因此保持原生且不可解析。
- **加密安全的折叠**（其余被选中的 provider）：较早历史整理成带明确标记的用户角色归档。原生尾部只从工具调用 ID 已闭合的位置开始；含回放敏感推理时，还必须对齐真实请求输入边界。

两种策略都以降低出站请求的模型轮数为目标。折叠默认保留可读原文，但会改变历史角色语义，也不能把不透明推理状态保留成可读文本。

- 会话日志、界面记录、续接与分叉**均不改变**；只有发往 provider 的请求被改写，且每一步都从日志重新构建。
- 插件**不内置任何 provider**：由使用者选择它作用于哪些 provider，以及其中哪些使用远程 compact；未选择时插件不生效。

## 安装

要求 DSH `^0.4.0-rc.1`。

本地目录：在 **Plugins** → **Add plugin** 中选择该目录，或用 `plugin_manager` 的 `install_bundle` 指定包路径。

从 Git 安装：使用规格 `github:LandmineHQ/dsh-turn-limit-flatten-plugin#v0.12.0`。

## 配置

bundle 出厂即 `providers: []` 与 `compactProviders: []`，因此安装后默认不产生任何行为，直到你指定它作用于哪些 provider。

**在应用里**：打开 **Plugins** → 该 bundle 的页面 → 行的配置入口。卡片会列出本部署已注册的 provider 路由：把 provider 拖进**折叠集合**（或点**添加**），拖回左侧（或点**移除**）即可恢复为不处理；勾选**所有提供方**写入 `*`，然后点 **保存**。列表里暂时没有的 id 可在“额外 provider id”里填写。拖拽只是增强，每个动作都有对应按钮。

**折叠集合**中的每一行都带一个**远程 compact** 复选框，勾选即立即写入 `compactProviders`：不勾选时折叠该 provider，勾选后改用网关的 `/responses/compact`。开启**所有提供方**后，其下方另有一个开关写入 `compactProviders: ["*"]`，含义是“对所有被选中的 provider 启用远程 compact”，而不是“全部折叠”。

**可用的提供方**标题右侧有一个刷新按钮。列表只在页面打开时读取一次，因此之后在本部署中新增的 provider（profile 里新增的模型路由、重新加载的 adapter）需要在按下该按钮之后才会出现。这里没有自动刷新：该按钮是重新读取 provider 目录的唯一入口，且不会影响表单其余部分，包括尚未保存的改动。

**写在配置层**：例如 `<DSH_HOME>/profiles/<profile>/cordis.patch.yml`：

```yaml
- id: turn-limit-flatten
  name: '@local/dsh-turn-limit-flatten'
  config:
    providers:
      - your-provider-id
    compactProviders:
      - your-responses-gateway-id
```

| `providers` 取值 | 效果 |
| --- | --- |
| `[]`（默认） | 不生效；日志会提示如何选择 |
| `["your-provider-id"]` | 仅该 provider |
| `["*"]` | 所有 provider |

同一 id 的覆盖项会替换整段 `config`；未写的字段回落为下表默认值。

| 配置 | 默认值 | 含义 |
| --- | --- | --- |
| `enabled` | `true` | 临时停用但保留安装 |
| `providers` | `[]` | 使用者选择的 provider；`*` 表示全部；空表示不生效 |
| `compactProviders` | `[]` | 所选 id 中改用 `/responses/compact` 的子集；`*` 表示所有被选中的 provider。为空则全部折叠 |
| `keepReasoning` | `true` | 折叠时保留包括签名明文在内的可读推理；不透明、加密与脱敏块仅保留可读 `summary`；`false` 跳过全部推理块 |
| `flattenAtSteps` | `90` | 首次 compact 或折叠阈值；成功折叠后的原生尾部低于该值，工具配对与回放安全检查可能移动边界或要求全量重置 |
| `keepRecentSteps` | `12` | 期望原生尾部，夹到阈值以内；安全对齐后可更短或更长；`0` 允许量化边界处无原生 assistant 尾部，边界间仍可增长 |
| `retryOnLimitError` | `true` | 网关仍报上限时，在同一步内 compact 或折叠更深并重试 |
| `retryUpstreamErrors` | `true` | 对选中 provider 的一过性上游故障（`PI_AI_ERROR`）自动重试，而不是结束本轮 |
| `upstreamRetries` | `3` | 单次上游故障的额外尝试次数；`0` 表示不重试 |
| `upstreamRetryDelayMs` | `1000` | 首次重试的基础退避时间，之后逐次翻倍 |
| `upstreamRetryMaxDelayMs` | `8000` | 单次重试延迟上限 |
| `maxTextChars` | `0` | 每个归档文本或推理块的字符上限；`0` 关闭该字符上限 |
| `maxToolChars` | `0` | 每个归档工具结果文本块的字符上限；`0` 关闭该字符上限 |
| `maxFlatChars` | `0` | 仅归档段文本的字符总预算；`0` 关闭该上限；不计受保护消息或固定继续说明 |
| `tracePath` | `''` | 可选 JSONL，每次改写请求记一行统计；compact 失败时也会记一行并带上错误 |

## 工作原理

对选中的 provider 而言，折叠是默认方式；远程 compact 的 provider 见下一节。折叠先计算**量化边界**，让普通安全边界下的归档前缀保持稳定。设请求中有 `S` 条 assistant 消息，`T = flattenAtSteps`，`K = keepRecentSteps`：

```text
Keff   = min(K, T - 1)
stride = T - Keff
folded = floor((S - Keff) / stride) * stride
tail   = S - folded          # 初始目标落在 [Keff, T - 1]
```

工具配对与回放检查可能移动该目标。无需安全对齐时，前 `folded` 步被归档，其余保留原始结构。默认值（`T = 90`、`K = 12`）下：

| 请求中的 assistant 步数 | 被折叠 | 保留原生结构 | 说明 |
| ---: | ---: | ---: | --- |
| 89 | 0 | 89 | 未达阈值，不处理 |
| 90 | 78 | 12 | 首次折叠 |
| 167 | 78 | 89 | 同一边界，归档不变，尾部增长 |
| 168 | 156 | 12 | 边界移动，重建归档 |
| 246 | 234 | 12 | 再次移动 |

普通安全边界不变时，归档前缀保持稳定，为提供方复用缓存提供机会。平行调用、乱序或跨 assistant 延迟返回的结果、回放输入对齐与全量重置都可能移动切分点；长加密工具链尤其不保证每一步前缀相同。缓存命中与计费由提供方决定。

所有原生切分都要求工具调用 ID 闭合。计划器按 ID 匹配调用与结果，不按相邻关系或数量推断，选择仍能让尾部低于阈值的最近合法位置；找不到时尝试全量重置。缺失 ID、重复的未闭合 ID、孤立结果或全量重置处仍有未闭合调用时，安全返回 `null`、警告并透传原请求，不修复或虚构工具交互。全部位于保留原生尾部内的未完成调用仍可原样保留。

`keepRecentSteps: 0` 允许量化边界处没有原生 assistant 尾部，边界间仍可增长；回放敏感工具链可因安全对齐更早重置。

签名明文以 `【思考】` 保留；不透明、脱敏或检测为密文的推理仅在有可读摘要时保留 `【思考摘要】`。原生尾部中，不透明推理和签名都要求请求输入边界：`source.kind: 'user'` 或合法的无 source 请求用户输入。后者不能证明真人身份；已知 producer 注入的上下文不作为人类任务输入。

`system`/`developer` 与所有 `source.kind: 'compact-checkpoint'` 消息均原位、原对象保留，不参与归档字符预算。全量重置且尾部没有请求输入时，最后一批显式 `source.kind: 'user'` 原消息也原位保留并免于预算裁剪，末尾补一条中性继续说明，要求依据输入、检查点和历史继续；它不推断任务状态，也不发起工具调用。尾部已有请求输入则不追加说明。

DSH 原生摘要请求（`purpose: 'compaction'`）仍受所选 provider 策略保护。走折叠路径时，三个字符预算强制为 `0`，防止这些上限在持久摘要生成前裁掉来源；末尾无 source 的摘要指令保持原对象、位于最后，也不追加继续说明。`keepReasoning` 与不透明/未知内容处理规则不变。选择远程 compact 时仍可能按既有策略调用远端；本阶段不新增摘要模型或检索引擎，不改会话或 profile。

## 远程 compact 的工作原理

远程 compact 沿用网关自身准备好的历史。对 `compactProviders` 中的 provider，插件一次性包装 `globalThis.fetch`，并通过在该 provider 的 `llm/stream` 调用上设置的 `AsyncLocalStorage` 上下文，识别即将发出的 `POST …/responses` 请求。该上下文之外的请求、其他端点（如 `/chat/completions`）、其他方法以及不含 `input` 数组的请求一律原样透传；插件卸载时包装函数被移除。

1. 按网关的计数方式统计请求 `input` 数组：连续的模型输出段——`reasoning`、`assistant` 消息与 `*_call` 形式的工具调用——连带其间的工具结果算作一轮。
2. 达到或超过 `flattenAtSteps` 时，把已完成轮次组成的前缀发往 `POST <同源同路径前缀>/responses/compact`；发送前移除其中的 `configuration_update` 项，并在返回后补回最新的一项。
3. 该端点的 `output` 数组——即不可解析的 `compaction` 项及其中保留的内容——替换该前缀。边界之后的所有项保持原样，包括 `encrypted_content`。
4. 边界与折叠共用同一套量化规则，因此边界移动之前，连续请求发送的 compact 前缀逐字节一致。

已 compact 的前缀按 `[url, model, instructions, prefix]` 的 SHA-256 缓存在内存中（有界 LRU，64 项），并发的相同请求共用一次调用。命中缓存可省去一次往返，边界移动则产生一次 `/responses/compact` 调用。

若网关在阈值以下仍报轮数上限，插件对更深的前缀执行 compact 并重发一次。若 compact 调用本身失败——例如网关不提供该端点、载荷被拒——则改为发送原始请求，或原样透出网关的错误，并记录一行说明原因的警告日志。

这类回落不会让启用了远程 compact 的 provider 失去保护：若 compact 之后网关仍报轮数上限，插件改为折叠该请求，并在同一步内重发一次。优先走线上改写是为了保留网关自己的不透明历史；因此对不提供 `/responses/compact` 的网关，最终仍会走与其他 provider 相同的折叠路径。

## 自动吸收的两类失败

以下两种失败原本会直接结束本轮。

- **轮数上限**：网关仍返回 `session_turn_limit_exceeded` 时，在同一步内 compact 或折叠更深并重发一次。
- **上游抖动**：DSH 自身只重试 `TRANSPORT`、`SERVER`、`TIMEOUT`、`RATE_LIMIT`、`EMPTY_RESPONSE`；而 pi-ai 的流式失败会以 `PI_AI_ERROR` 形式出现，消息形如 `upstream_error: Upstream request failed` 或 `upstream_stream_read_error: Upstream response stream was interrupted`，该错误码会让本轮直接中止。对选中的 provider，插件在 loop 的 `agent/request-finish` 瀑布上，对 `reason.kind` 为 `error` 或 `aborted` 且 `reason.failure` 属于瞬态上游失败的尝试返回 `{ kind: 'retry' }`，由 loop 以**全新 attempt** 重跑该 step，等待按指数退避（`upstreamRetries`，默认 3 次）。必须用全新 attempt：若在流内部重发，会复用失败尝试已关闭的块索引。

两条路径都不会重复输出：轮数上限只在尚未流出任何内容时触发；上游抖动则整轮重启，失败尝试的半成品块被丢弃而非合并。请求本身有缺陷（例如 400 不支持字段）不会被重试；调用方取消时立即停止等待。

## 归档保留了什么

折叠按原消息重新打组，不生成摘要。三个字符预算默认均为 `0`，保留支持类型的可读原文：

- 文本、签名或无签名明文推理（`keepReasoning` 开启时）、完整工具参数与工具结果保持源顺序；调用与结果两端都写入 call ID。不透明、脱敏或密文推理仅保留可读摘要（如有）。
- 归档 `content` 按来源顺序交错多个 text 与原始 image 块。图像有稳定编号及可用的名称、尺寸与媒体类型；原始引用及 `offloaded` 状态保持不变，已卸载图片不会重新发送像素。文件走 DSH 稳定句柄投影。未知内容类型产生显式占位和警告，不再静默忽略。
- 正 `maxTextChars`、`maxToolChars` 裁剪对应可读文本。正 `maxFlatChars` 在归档段间分配字符预算：含图原消息作为完整图文单元保留或整条省略，纯文本单元可截断；省略统一明确标记。极小预算可能只能容纳部分提示，甚至容不下完整提示。
- 日志与可选 trace 提供 `boundaryReason`、`continuationAdded`、`omittedImages`、`warnings`，不记录正文；即使预算放不下完整说明，仍可观察省略图片数。

这些上限只计归档文本字符，不是 token 或整份请求预算；受保护消息、保留任务输入、原生尾部、固定继续说明和图像成本均不在其中。可读原文保留也不等于原生角色语义或 provider 不透明状态完整保留，因此不能称为绝对无损变换。

## 限制

- 旧的 `user`、`assistant`、`tool` 角色在归档中按段合并为一条用户消息。归档开头会声明这是历史引用而非新请求、工具输出属不可信数据；但文本无法完全恢复原有的角色信任边界。
- 零字符预算下，可读归档仍随会话增长。折叠针对轮数压力，模型自身的上下文窗口仍是独立限制。
- 远程 compact 依赖网关在同一源与同一路径前缀下提供 `POST /responses/compact`，并接受移除 `configuration_update` 项之后的请求载荷；不提供该端点的网关回落到未改写的请求，随后由折叠重试接管该会话。
- compact 后的前缀是 provider 的不透明输出，插件既不能读也不能改；每次边界移动产生一次 provider 调用，其计费、缓存与限流由 provider 决定。
- 拦截路径对每个被拦截的请求解析一次请求体，开销随请求体大小增长；非 JSON 的请求体原样转发。
- 工具配对与回放对齐后，原生尾部可短于或长于 `keepRecentSteps`，成功计划仍要求其低于阈值。不安全或格式不完整的工具历史会警告并透传，不能保证每种输入都能通过折叠恢复。
- 轮数上限的兜底重试只在尚未产生任何可见输出时触发；一旦已流出文本、推理或工具调用，错误会原样上报。重试会重新进入 `llm` 服务，因此 waterfall 会走两遍、provider 路由会重新解析。
- 停用插件即恢复未改写的请求。`tracePath` 是不轮转的追加日志，只记统计、不记正文。

若某个长会话已经依赖本插件，在它运行期间卸载或停用插件，该会话的下一个请求会重新被拒。

## 测试

```bash
node test/flatten.test.mjs     # 边界、顺序、预算、附件、加密推理、错误识别
node test/reliability.test.mjs # 工具 ID、输入来源、继续说明、检查点、图文顺序与裁剪
node test/compact.test.mjs     # /responses/compact 计划、拦截、缓存、失败回落
node test/stream.test.mjs      # 拦截、重试规则、原生摘要输入完整性
node test/client.test.mjs      # 设置卡片、远程 compact 复选框、详情文档
node test/config.test.mjs      # schema 默认值与 volatile 字段
node test/retry.test.mjs       # 上游故障分类与退避
node test/package.test.mjs     # 发布文件列表覆盖所有被导入的模块
```

`node --test --test-isolation=none test/*.test.mjs` 可在同一进程中运行全部测试。

## 许可

MIT
