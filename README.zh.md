# dsh-turn-limit-flatten

[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）插件。

部分模型网关会按**单次请求中携带的模型轮数**计数，达到上限后直接拒绝整段会话：参考网关上第 101 轮会返回 HTTP 400 `session_turn_limit_exceeded`，该轮在模型产生任何输出之前就被终止；而后续请求仍携带同样的历史，于是会话持续被拒。

本插件按 provider 分别采用两种方式把请求保持在阈值以内：

- **远程 compact**（`compactProviders`）：在 HTTP 请求层改写，改为调用网关自身的 `POST /responses/compact`，加密推理与 `compaction` 项因此保持原生且不可解析。
- **加密安全的折叠**（其余被选中的 provider）：较早历史折叠成一条带明确标记的用户角色文本归档，保留尾部从真实的 `user` 轮次起算，避免加密推理块被拼接在归档消息之后。

两种方式都让网关看到的模型轮数大幅下降，会话带着原有内容继续运行。

- 会话日志、界面记录、续接与分叉**均不改变**；只有发往 provider 的请求被改写，且每一步都从日志重新构建。
- 插件**不内置任何 provider**：由使用者选择它作用于哪些 provider，以及其中哪些使用远程 compact；未选择时插件不生效。

## 安装

要求 DSH `^0.2.2-rc.5`。

本地目录：在 **Plugins** → **Add plugin** 中选择该目录，或用 `plugin_manager` 的 `install_bundle` 指定包路径。

从 Git 安装：使用规格 `github:LandmineHQ/dsh-turn-limit-flatten-plugin`。

## 配置

bundle 出厂即 `providers: []` 与 `compactProviders: []`，因此安装后默认不产生任何行为，直到你指定它作用于哪些 provider。

**在应用里**：打开 **Plugins** → 该 bundle 的页面 → 行的配置入口。卡片会列出本部署已注册的 provider 路由：把 provider 拖进**折叠集合**（或点**添加**），拖回左侧（或点**移除**）即可恢复为不处理；勾选**所有提供方**写入 `*`，然后点 **保存**。列表里暂时没有的 id 可在“额外 provider id”里填写。拖拽只是增强，每个动作都有对应按钮。

**折叠集合**中的每一行都带一个**远程 compact** 复选框，勾选即立即写入 `compactProviders`：不勾选时折叠该 provider，勾选后改用网关的 `/responses/compact`。开启**所有提供方**后，其下方另有一个开关写入 `compactProviders: ["*"]`，含义是“对所有被选中的 provider 启用远程 compact”，而不是“全部折叠”。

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
| `keepReasoning` | `true` | 折叠时保留归档中的明文推理。加密与脱敏推理块始终剥离，仅保留其可读的 `summary`；设为 `false` 则整体跳过推理块 |
| `flattenAtSteps` | `90` | 首次 compact 或折叠阈值，未处理的尾部保持在其之下；间隔为 `flattenAtSteps - min(keepRecentSteps, flattenAtSteps - 1)` |
| `keepRecentSteps` | `12` | 期望保留的近期原生尾部下限，会被夹到阈值以内；设为 `0` 表示一次性归档全部已完成轮次 |
| `retryOnLimitError` | `true` | 网关仍报上限时，在同一步内 compact 或折叠更深并重试 |
| `retryUpstreamErrors` | `true` | 对选中 provider 的一过性上游故障（`PI_AI_ERROR`）自动重试，而不是结束本轮 |
| `upstreamRetries` | `3` | 单次上游故障的额外尝试次数；`0` 表示不重试 |
| `upstreamRetryDelayMs` | `1000` | 首次重试的基础退避时间，之后逐次翻倍 |
| `upstreamRetryMaxDelayMs` | `8000` | 单次重试延迟上限 |
| `maxTextChars` | `0` | 折叠时每条归档文本或思考的字符上限；`0` 表示完整保留 |
| `maxToolChars` | `0` | 折叠时每条归档工具结果的字符上限；`0` 表示完整保留 |
| `maxFlatChars` | `0` | 折叠时所有归档块的字符总预算；`0` 表示完整保留 |
| `tracePath` | `''` | 可选 JSONL，每次改写请求记一行统计 |

## 工作原理

对选中的 provider 而言，折叠是默认方式；远程 compact 的 provider 见下一节。折叠发生在**量化边界**上，使连续请求保持嵌套、便于提供方复用缓存前缀。设请求中有 `S` 条 assistant 消息，`T = flattenAtSteps`，`K = keepRecentSteps`：

```text
Keff   = min(K, T - 1)
stride = T - Keff
folded = floor((S - Keff) / stride) * stride
tail   = S - folded          # 始终落在 [Keff, T - 1]
```

前 `folded` 步被归档为文本，其余保留原始结构。默认值（`T = 90`、`K = 12`）下：

| 请求中的 assistant 步数 | 被折叠 | 保留原生结构 | 说明 |
| ---: | ---: | ---: | --- |
| 89 | 0 | 89 | 未达阈值，不处理 |
| 90 | 78 | 12 | 首次折叠 |
| 167 | 78 | 89 | 同一边界，归档不变，尾部增长 |
| 168 | 156 | 12 | 边界移动，重建归档 |
| 246 | 234 | 12 | 再次移动 |

同一折叠边界内归档逐字节不变、请求只在末尾增长，因此前缀可被提供方的缓存复用；边界移动会用归档文本替换原始历史，预期产生一次缓存未命中。缓存命中与计费由提供方决定，本插件不作保证。

`system`/`developer` 消息保持原位置，因为 DSH 在其中记录动态工具增删。历史因此按这些消息分段归档，字符预算在各段之间共享。

归档中的推理按来源区分处理：provider 加密或脱敏的推理块不会转成文本，因为密文对模型没有可用信息。这类块在 provider 给出可读 `summary` 时以 `【思考摘要】` 保留，明文推理则沿用 `【思考】`。

## 远程 compact 的工作原理

远程 compact 沿用网关自身准备好的历史。对 `compactProviders` 中的 provider，插件一次性包装 `globalThis.fetch`，并通过在该 provider 的 `llm/stream` 调用上设置的 `AsyncLocalStorage` 上下文，识别即将发出的 `POST …/responses` 请求。该上下文之外的请求、其他端点（如 `/chat/completions`）、其他方法以及不含 `input` 数组的请求一律原样透传；插件卸载时包装函数被移除。

1. 按网关的计数方式统计请求 `input` 数组：连续的模型输出段——`reasoning`、`assistant` 消息与 `*_call` 形式的工具调用——连带其间的工具结果算作一轮。
2. 达到或超过 `flattenAtSteps` 时，把已完成轮次组成的前缀发往 `POST <同源同路径前缀>/responses/compact`；发送前移除其中的 `configuration_update` 项，并在返回后补回最新的一项。
3. 该端点的 `output` 数组——即不可解析的 `compaction` 项及其中保留的内容——替换该前缀。边界之后的所有项保持原样，包括 `encrypted_content`。
4. 边界与折叠共用同一套量化规则，因此边界移动之前，连续请求发送的 compact 前缀逐字节一致。

已 compact 的前缀按 `[url, model, instructions, prefix]` 的 SHA-256 缓存在内存中（有界 LRU，64 项），并发的相同请求共用一次调用。命中缓存可省去一次往返，边界移动则产生一次 `/responses/compact` 调用。

若网关在阈值以下仍报轮数上限，插件对更深的前缀执行 compact 并重发一次。若 compact 调用本身失败——例如网关不提供该端点、载荷被拒——则改为发送原始请求，或原样透出网关的错误，并记录一行说明原因的警告日志。

## 自动吸收的两类失败

以下两种失败原本会直接结束本轮。

- **轮数上限**：网关仍返回 `session_turn_limit_exceeded` 时，在同一步内 compact 或折叠更深并重发一次。
- **上游抖动**：DSH 自身只重试 `TRANSPORT`、`SERVER`、`TIMEOUT`、`RATE_LIMIT`、`EMPTY_RESPONSE`；而 pi-ai 的流式失败会以 `PI_AI_ERROR` 形式出现，消息形如 `upstream_error: Upstream request failed` 或 `upstream_stream_read_error: Upstream response stream was interrupted`，该错误码会让本轮直接中止。对选中的 provider，插件在 loop 的 `agent/request-error` 瀑布上返回 `{ kind: 'retry' }`，由 loop 以**全新 attempt** 重跑该 step，等待按指数退避（`upstreamRetries`，默认 3 次）。必须用全新 attempt：若在流内部重发，会复用失败尝试已关闭的块索引。

两条路径都不会重复输出：轮数上限只在尚未流出任何内容时触发；上游抖动则整轮重启，失败尝试的半成品块被丢弃而非合并。请求本身有缺陷（例如 400 不支持字段）不会被重试；调用方取消时立即停止等待。

## 归档保留了什么

折叠是**重新打组**而非摘要，默认不缩写任何内容：

- 每条被归档的消息都按原顺序**完整**渲染：用户文本、助手文本、`【思考】` 明文推理、完整的工具调用参数、完整的工具结果。加密推理块是唯一例外：它们被剥离，仅在 provider 给出可读摘要时保留一段 `【思考摘要】`。
- 图像以原始 `image` 内容块随归档消息一并发送，像素因此保留；正文里同时标注名称、尺寸与媒体类型。文件用 DSH 自己的稳定文件句柄渲染，与正常请求一致。
- `maxTextChars`、`maxToolChars`、`maxFlatChars` 默认全部为 `0`，即完整保留。三者任一设为正数即可为"可能超出模型上下文窗口"的部署加上限。

## 限制

- 旧的 `user`、`assistant`、`tool` 角色在归档中按段合并为一条用户消息。归档开头会声明这是历史引用而非新请求、工具输出属不可信数据；但文本无法完全恢复原有的角色信任边界。
- 由于归档是逐字保留的，它会随会话增长：内容约等于整份历史减去保留的尾部。轮数上限因此被绕开，剩下的唯一约束是模型自身的上下文窗口。
- 远程 compact 依赖网关在同一源与同一路径前缀下提供 `POST /responses/compact`，并接受移除 `configuration_update` 项之后的请求载荷；不提供该端点的网关回落到未改写的请求。
- compact 后的前缀是 provider 的不透明输出，插件既不能读也不能改；每次边界移动产生一次 provider 调用，其计费、缓存与限流由 provider 决定。
- 拦截路径对每个被拦截的请求解析一次请求体，开销随请求体大小增长；非 JSON 的请求体原样转发。
- 当保留尾部含加密推理时，折叠边界必须落在真实的 `user` 轮次，或在单条工具调用链上不存在该轮次时做全量重置；原生尾部因此可能短于 `keepRecentSteps`。
- 轮数上限的兜底重试只在尚未产生任何可见输出时触发；一旦已流出文本、推理或工具调用，错误会原样上报。重试会重新进入 `llm` 服务，因此 waterfall 会走两遍、provider 路由会重新解析。
- 停用插件即恢复未改写的请求。`tracePath` 是不轮转的追加日志，只记统计、不记正文。

若某个长会话已经依赖本插件，在它运行期间卸载或停用插件，该会话的下一个请求会重新被拒。

## 测试

```bash
node test/flatten.test.mjs   # 边界、顺序、预算、附件、加密推理、错误识别
node test/compact.test.mjs   # /responses/compact 计划、拦截、缓存、失败回落
node test/stream.test.mjs    # 拦截、重试规则、provider 选择
node test/client.test.mjs    # 设置卡片、远程 compact 复选框、详情文档
node test/config.test.mjs    # schema 默认值与 volatile 字段
node test/retry.test.mjs     # 上游故障分类与退避
node test/package.test.mjs   # 发布文件列表覆盖所有被导入的模块
```

`node --test test/` 可一次运行全部测试。

## 许可

MIT
