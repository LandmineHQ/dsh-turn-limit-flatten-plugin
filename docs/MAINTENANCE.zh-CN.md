# 维护记录：代码审计与已知问题

本文件记录开发期一次完整代码审计的发现、修复与残余风险，供后续维护者参考。设计说明见 [DESIGN.zh-CN.md](DESIGN.zh-CN.md)。

## 已修复的缺陷

1. **provider 被硬编码进能力。** 早期版本把某个 provider 写进 patch 与代码默认值，使一个通用能力与特定端点绑定。现在插件不含任何 provider 名称：`providers` 由使用者显式选择，`["*"]` 表示全部，空数组或缺失字段都视为未选择，插件保持不生效并记录一次提示日志。
2. **量化边界在较大保留数时越界。** 早期实现用 `stride = max(T - K, K + 1)`，当 `K` 接近或超过 `T/2` 时步幅退化为 `K + 1`，未折叠尾部可能达到或超过阈值（`K=50, T=90` 时尾部可达 100），于是每步先被拒一次再兜底折叠；强制折叠路径也绕过了阈值夹取。现在两条路径都把 `K` 夹在 `T - 1` 以内，`stride = T - K`。
3. **较早的 system/developer 消息被提到历史之前。** 早期实现把折叠前缀中的这类消息集中到归档之前，破坏动态工具增删的时序。现在它们原位保留，普通消息按连续区段分段归档。
4. **字符预算可越界且可能丢失较新历史。** 早期裁切让首条归档消息不受总预算约束，并在遇到超大尾项时放弃所有更近的内容。现在总预算在归档段间平均分配，各段预留省略提示、保留段首与近期尾部；含图原消息在总预算下整单元保留或整条省略，纯文本单元可截断。极小预算容不下完整提示时通过 warnings 与 `omittedImages` 保持可观察。
5. **附件信息静默降级及图文错位。** 文件走 DSH `llm.fileRequestText()` 稳定句柄投影，不可用时给出明确占位；原始 image 块按源顺序与文本交错，附稳定编号和可用元数据，保持原引用/`offloaded` 状态，已卸载像素不重新发送。总预算裁剪只删除被省略单元的图片，不再整段删图，也不声称省略后的图片仍随消息发送。
6. **文档与实现不一致。** README 曾声称折叠后无法复用缓存，也曾把完整原文和图片保留说成绝对承诺。现明确普通安全边界下有缓存复用机会，工具/回放对齐和 full reset 不保证每步前缀稳定；可读原文归档不等于原生角色或不透明状态无损。

## 第一阶段：归档可靠性

本阶段只强化请求派生视图，不新增摘要模型或检索引擎，不改 session/profile，不要求版本升级或安装。

- **工具 ID 与边界。** call 与 result 均写入 ID，所有 native 切分要求 ID 闭合。平行、乱序及跨 assistant 延迟结果会移动切分；找不到低于阈值的安全尾部时 full reset。缺失 ID、重复 open ID、孤立 result 或 reset 处仍未闭合时，计划安全返回 `null` 并警告透传，不复制/补造调用或结果。
- **量化与零尾部。** `keepRecentSteps: 0` 允许量化边界处没有原生 assistant 尾部，边界间仍可增长，并非每次请求都全量重置；回放敏感工具链可因安全对齐更早重置。
- **输入来源与继续执行。** `source.kind: 'user'` 和合法无 source `RequestUserInput` 可作请求边界，后者不能证明真人；已知 producer 上下文不视为人类任务。full reset 且尾部无请求输入时，最后一批显式人类输入原位、原对象保留，末尾追加不推断任务状态的中性继续说明；尾部已有请求输入则不追加。无 source 输入不用于保留“人类任务批次”。
- **不透明状态与签名。** 签名明文归档保留；opaque/redacted/ciphertext 仅保留可读 summary。签名仍使 native replay 尾部要求请求输入边界；`keepReasoning` 开关维持原义。
- **受保护消息与预算。** 所有 `compact-checkpoint` source 消息均原位、原对象保留，不计字符预算。`maxFlatChars` 只约束 archive 文本，不计 checkpoint、system/developer、保留任务输入、native 尾部、图像成本或固定继续说明。含图单元原子性针对总预算，独立的正单项文本上限仍生效。
- **原生摘要协作。** `purpose: 'compaction'` 仍按 provider 策略处理；纯折叠时三项字符预算强制 `0`，防止预算先裁掉摘要来源；`keepReasoning` 及不透明内容规则不变，不能声称所有可读字符一概保留。末尾无 source 摘要指令原对象最后保留，不加继续说明；选远程 compact 仍可能按既有策略调用远端。
- **诊断。** 新增 `boundaryReason`、`continuationAdded`、`omittedImages`、`warnings`，日志/trace 不记正文。未知内容块产生显式 marker 与 warning；极小预算放不下完整省略说明时同样可诊断。

## 残余限制

- 兜底重试会重新进入 `llm` 服务：waterfall 走两遍（其它监听器也会收到第二次调用），provider 路由重新解析。公开 API 缺少“复用已 prepared 注册重发”的入口，这是接口层面的限制。
- 归档把多个历史角色合并为用户文本，角色信任边界只能靠明确提示缓解，无法完全重建。
- `tracePath` 是不轮转的追加日志；长期开启需自行轮转。默认关闭且只记录统计。

## 0.8.0：远程 compact 路径的审计结论

0.8.0 新增 `compact.js`：对 `compactProviders` 中的 provider，在 `ctx.effect` 中包装一次 `globalThis.fetch`，以 `llm/stream` 上设置的 `AsyncLocalStorage` 上下文限定作用域，把请求 `input` 前缀交给网关的 `POST …/responses/compact` 并以返回的 `output` 替换该前缀。折叠路径同时改为加密推理安全版本（剥离加密块、边界对齐真实 `user` 轮次、必要时全量重置）。

审计确认的残余风险：

1. **进程级 `fetch` 包装。** 该包装对全进程可见，作用域靠上下文限定：只有处于 compact provider 的 `llm/stream` 上下文内、且目标路径以 `/responses` 结尾的 POST 才会被读取请求体并可能被改写，其余一律透传，卸载时恢复原函数。若后续某适配器在该上下文中向 `/responses` 发送非标准载荷，仍会经过同一路径；「无 `input` 数组即透传」是现有的兜底。
2. **端点可用性与计费。** `/responses/compact` 是否提供、如何计费与限流由网关决定。插件仅在调用失败时回落为发送原始请求，并把网关的原始错误原样返回，不重试 compact 调用本身。
3. **不透明推理识别仍含启发式后备。** 当前不再把 `signature`/`thinkingSignature` 单独认作密文；它们仅影响 native replay 边界。opaque/redacted 标记与密文文本形态用于归档过滤，误判仍可能影响可读文本保留；应按 adapter 明确类型补回归样例，`keepReasoning: false` 会跳过全部推理。
4. **前缀缓存为有界内存缓存。** LRU 上限 64 项，仅保存 provider 返回的项，不保存请求体；in-flight 表只保存正在去重的调用，随调用结束清空。

## 内存与资源结论

未发现常驻内存泄漏：插件不维护 per-session 状态、不持有定时器或长期正文缓存；监听随插件 Context 释放；每次 stream 的中间状态仅存活于该请求。Trace 追加写入有错误捕获并在写完释放文件句柄。计划重建复杂度随历史线性增长，属于单次请求内的短期分配。

## 现场观察（匿名化）

一次真实运行中出现了有力的正反证据：插件生效期间，一个长会话在同一 provider 上连续运行 23 步未被拒；插件被卸载后 3 秒，该会话下一个请求即以轮数上限被拒，且该 provider 的后续请求持续失败，直到切换到其他 provider。结论有两点：

- 折叠确实解除了该会话的上限阻塞；
- **已经依赖本插件的长会话，在其运行期间卸载或停用插件，会让下一个请求立即失败。** 升级插件时应在会话空闲、或用同一版本覆盖安装的方式更新。

同一现场也暴露一个尚未闭合的问题：那次失败请求按日志重建为 243 条 assistant 消息（折叠后应剩 87 个保留段），而网关报的是 105 轮，三者互不相等。这说明 DSH 真实出站请求与日志重建之间存在投影/裁剪差异，仅凭日志无法唯一反推网关的计数口径；受控探针只能证明计数取决于实际载荷构成。因此本插件的阈值应视为保守估计，`retryOnLimitError` 是必要安全网；`tracePath` 中的 `sent`/`before` 指标（assistant 消息数、工具调用数、工具结果数、用户消息数、模型输出段数）用于下次触发时与网关数值直接比对以完成校准。

## 测试

```bash
node test/flatten.test.mjs     # 基础边界、顺序、预算、附件、加密推理、错误识别
node test/reliability.test.mjs # ID 闭合、输入来源、全量重置、图文顺序/预算、签名与不透明推理
node test/compact.test.mjs     # 线上计划、拦截、缓存、失败回落
node test/stream.test.mjs      # 拦截、重试、原生摘要预算例外、句柄透传
node test/client.test.mjs      # 设置卡片、远程 compact 复选框、详情文档
node test/config.test.mjs      # schema 默认值与 volatile 字段
node test/retry.test.mjs       # 上游故障分类与退避
node test/package.test.mjs     # 发布文件列表覆盖被导入模块
```

未覆盖：provider 实际计费与缓存命中率、HMR 路由竞态、以及本仓库之外的任何部署环境。
