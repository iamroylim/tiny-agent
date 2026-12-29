# Tiny Agent 技术方案 · 从一次审批到可恢复执行

**架构基线已定稿 · Lab / Cloud · 2026-12-29**　[首页](../README.md) · [实现与接口](cloud.md) · [选型调研](research.md) · [六讲导读](workshop.html)

目标是让读者能解释一次修改从模型提议到最终生效的全过程，并能通过实验推翻错误的设计假设。默认在本机打开 Web Console，使用本机模型操作[多文件工作区](project.md)，从[实时数据流](live-flow.md)查看每次调用。需要固定步数时再选择离线练习。把相同代码部署为 Control 和两个 Worker 后，再研究竞争、接管与降级。CLI 保留现状，不进入本轮开发范围。

**阅读约定**　[交互总图](../web/execution.html)和下表对应当前工作区。分层配图只展开各自讨论的主路径。按第 5 节核对实现与验收边界。这里的 Cloud 指本机模拟的多进程部署，面向单用户、单练习项目。

### 先从两条线建立全貌

| 层次 | 已经能动手验证 | 验收时看什么 |
| --- | --- | --- |
| Runtime · 配置 | [配置面板](runtime.md#settings)管理决策预算、两类空转阈值、系统消息、工具清单和权限 | `settings` 让新任务使用新版本，同时验证旧审批能够接管 |
| Runtime · 对话 | 同一会话串行多轮、父链恢复问答、按[Token 预算](context-engineering.md)压缩历史、打断与继续、取消、撤销 | [会话实验](decisions/0003-session-workspace.md)中检查点决定从哪一步继续，会话头决定下一轮读哪版源码 |
| Runtime · 决策 | 加载 Skill、读文件、提出替换、MCP 检查、单次审批或只读、重复调用与缺乏进展检测、步数上限、只读子 Agent 复核 | 对比 `loop`、`handoff`、`subagent`。模型提出的编辑必须经过程序校验 |
| 服务 · 执行 | Control 收件、Worker 租约接管、模型能力筛选和故障切换、envd 创建与销毁 | [模型网关](decisions/0005-model-gateway.md)按决策步登记尝试，[沙箱](decisions/0004-sandbox-lifecycle.md)按认领绑定 |
| 服务 · 状态 | PG 管租约和发布版本、Redis 唤醒与增量、对象存储管快照、项目便签和知识检索 | `zombie-worker` 验证过期提交被拒，`retrieval` 验证资料版本。Lab 使用内嵌或本地替代实现 |
| 服务 · 质量 | Tiny Langfuse 的调用树、耗时、用量和人工评分，Tiny Promptfoo 的矩阵、断言和逐格 Trace | 一次运行结束、检查通过、答案令用户满意，分别查看终态、自动检查、人工评分 |

**学习顺序**　先在控制台走一次审批和撤销，再用 `npm run experiment -- conversation` 对照数据库断言。之后各跑一次 `sandbox-id` 与 `routing`，看清哪个 ID 换了、哪个 ID 必须保持不变。最后看一条 Trace，挑一个失误编成可重复的评测。

| 阅读线索 | 设计与实验 |
| --- | --- |
| A 提出编辑后退出，B 从哪一步继续？ | [Runtime、Harness 与恢复](runtime.md) · `npm run experiment -- handoff` |
| B 换成另一台机器，第二轮还能看到上次修好的文件吗？ | [交互拓扑与存储故障](session-routing.html) · [ADR 0003 · 会话与工作区](decisions/0003-session-workspace.md) |
| 记忆在等待审批时改变，批准对应哪个版本？ | [ADR 0001 · 记忆](decisions/0001-memory.md) · `npm run experiment -- retrieval` |
| 能执行 JavaScript 为什么还不能直接开放 npm test？ | [ADR 0002 · 沙箱](decisions/0002-sandbox.md) · `npm run experiment -- sandbox` |
| 已经写进 S3 的内容为何可能从未生效？ | [发布与恢复](#publish) · `npm run experiment -- zombie-worker` |
| Agent 已结束意味着修改一定正确吗？ | [观测与评测](#observe) · `npm run experiment -- promptfoo` |

## 1　定下来的架构

![Control、Worker、PG、Redis、S3、envd 与两条模型及检查路径](figures/cloud.svg)

同一份 TypeScript 工程有两种装配方式。职责边界由调用和提交权限决定，独立部署只在需要展示进程故障时引入。

| 边界 | Lab 默认 | Cloud 实验 | 两种模式共用的约束 |
| --- | --- | --- | --- |
| 接入与调度 | 一个 Node 进程内的 Control 和一个 Worker | 一个 Control、两个 Worker | 浏览器只访问 Control。一个 Worker 同时处理一个 Run |
| 持久状态 | PGlite，连接池上限 1 | PostgreSQL 17 | SQL 保存状态、租约、版本和发布指针。Lab 可以验证顺序接管，真实并发须另测 |
| 通知 | 进程内 EventEmitter | Redis Pub/Sub | 可丢失。Worker 每秒扫描 SQL，SSE 每 1.5 秒补读事件 |
| 对象 | 本地文件排他创建 | SeaweedFS 的 S3 兼容接口 | gzip 快照使用新键，提交指针后才能读取该版本 |
| 执行 | 每次认领按需启动 envd | 各 Worker 独立创建和回收 envd | 项目工具操作内存文件映射，练习工具按调用重建目录。MCP 服务按检查启动，QuickJS 按次创建 |
| 模型 | 脚本或本机 Ollama / OpenAI 兼容接口 | 默认脚本 | 网关只接受回环地址。容器回环指向自身，体验宿主模型优先用 Lab |

### 工程选择的依据

- **小循环和显式依赖。** 借鉴 [Pi 的循环](https://docs.earendil.com/pi/latest/how-pi-works)与 [Codex 的客户端和编排分工](https://openai.com/index/unlocking-the-codex-harness/)。Runtime 只依赖三个回调。暂不引入图引擎，读者能在一个文件内找到消耗预算、存档和停止的位置。
- **中断可恢复。** [LangGraph 的中断](https://docs.langchain.com/oss/javascript/langgraph/interrupts)说明持久化与重入时的副作用问题。这里把恢复位置细化到单次工具调用。日后如出现跨任务依赖、长定时器、并行分支汇合，再比较成熟工作流引擎的重放和迁移成本。
- **工具按能力授权。** [OpenCode 的权限](https://opencode.ai/docs/permissions/)提供 allow、ask、deny 语义。练习场只需要固定的动作、路径和审批组合，权限检查由程序执行。三层保护使用有界参数，主任务可在面板修改，CLI 和独立复核使用自己的默认限制。
- **可读的状态优先。** PG 认领、即时通知、对象存储分别解决竞争、延迟和快照体积。对于一个小文件，单表存 JSON 也可行。保留对象层是为了能实际演示上传中断和过期提交。选型依据是这些机制有公开实现、可复现且适合教学，未做市场份额排名。

## 2　模块契约与依赖方向

| 入口和所有者 | 输入 → 输出 | 不能越过的边界 |
| --- | --- | --- |
| [Web Console](../web/scripts/runs.js) | 用户任务、审批选择、事件游标 → 任务详情与差异 | 刷新后重取服务端状态。浏览器缓存的提案不授予权限 |
| [Control](../src/control/server.ts) | 本机 HTTP、SSE → Run、命令回执、事件流 | 校验 Host、Origin、请求体与状态。无身份体系，禁止公网部署 |
| [知识与记忆](../src/domains/memory/knowledge.ts) | 提示版本、项目便签、已确认资料 → 有界上下文 | 新 Run 固定输入，旧 Run 恢复不重新检索。记忆没有工具权限 |
| [队列与执行权](../src/infra/db.ts) | 幂等键 → Run，认领 → Attempt | 唯一键防重复收件，租约和 epoch 拒绝失效写入 |
| [会话](../src/control/sessions.ts) | 会话 ID 与预期版本 → 当前基线、活动任务与历史 | 同时只允许一个未结束任务。发布与撤销都必须检查当前版本和头指针 |
| [Worker / Harness](../src/worker/runner.ts) | 已认领任务与快照 → 三个回调、续租、复核、终态 | 等待人时释放租约。调用模型、沙箱和对象 I/O 都退出 SQL 事务后执行 |
| [Runtime](../src/core/runtime.ts) | Run + Decide + Execute + Journal → end | 只决定何时做下一步。无数据库连接、网络凭据或进程管理 |
| [路由](../src/llm/router.ts) | 命名配置和工具能力 → 最多两个合格候选 | 仅明确繁忙响应允许切换一次。流式成功响应中断后不拼接另一份答案 |
| [网关](../src/llm/gateway.ts)与[上下文](../src/core/context.ts) | 历史、工具描述 → 一个提案或答案，另报用量与可选增量 | 拒绝一次多调用和损坏的响应。离线脚本用于复现，无法衡量模型质量 |
| [工具与技能](../src/core/tools.ts) | 结构化调用 → 校验后的动作或拒绝结果 | 模型先看到技能描述，按名取正文。Skill 无法安装新命令或提升权限 |
| [envd](../src/sandbox/envd.ts)与 [MCP](../src/sandbox/mcp.ts) | 授权、源码、调用 → 结果和新副本 | envd 处理文件工具。MCP 运行受信服务，只有指定的同步 JS 进入 QuickJS |
| [复核](../src/core/learning.ts) | 最终源码 → 独立检查和 checks 分 | 只读、固定测试、独立预算。复核直接走 MCP，不拿主任务编辑权限 |
| [观测](../src/observability/trace.ts)与[评测](../src/observability/evals.ts) | Run 或 Cell → Trace、评分、矩阵 | 评测走 Control 内的基线或纯文本模型接口，不能调 Agent 工具 |

<a id="publish"></a>
## 3　数据怎么才算生效

![基础十二张表、快照指针、逻辑 Trace 与派生关系](figures/data.svg)

基础图外的第 13 张表 `tiny_sessions` 记录初始源码和当前已发布的 Run。`tiny_runs.parent_run_id` 串起版本。第 14 张表 `tiny_runtime_config` 只保存最新设置。每个 Run 在收件时把配置和版本复制进 `context.runtime`。参见[完整关联和状态](cloud.md)与[连续撤销实例](decisions/0003-session-workspace.md)。

**排队和提交分开处理。** 两个 Worker 同时抢任务时，[SKIP LOCKED](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE) 可以跳过已锁行。事务提交后行锁已释放，随后十几秒的执行权要靠租约维持。只检查租约还不够，旧 Worker 可能把新 Worker 续的租约误当成自己的。每次发布都必须同时检查 Run ID、epoch、running 和数据库时钟下的截止时间。

**一次发布的顺序**见 [publish](../src/infra/objects.ts) 和 [owned](../src/infra/db.ts)。

1. 先在 `tiny_objects` 登记随机键，再向对象存储写入压缩的 `{run, source}`。新键配合 [S3 条件创建](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) 避免覆盖旧版本。S3 兼容服务需单独验证条件写行为。
2. 在短事务中锁定 Run 并验证执行权，更新 `snapshot`、`steps` 与已消费的审批。新步骤同时登记 dispatch，事务提交是该快照对系统生效的时点。
3. 上传后、提交前崩溃会留下无主对象。Control 每分钟最多清理 32 个超过一小时的旧对象，跳过当前指针和活跃 epoch。重试可能多做一次计算，旧 Worker 无权覆盖新版本。

**Redis 只缩短等待。** [Pub/Sub 采用至多一次投递](https://redis.io/docs/latest/develop/pubsub/)。`tiny:wake` 双向通知，`tiny:delta` 从 Worker 发往 Control。断线后从 `tiny_events.seq` 补持久事件，无法补每个字符。当前 Stream 只写事件种类且没有消费者。定稿目标是删掉该冗余写入，给独立 Streams 实验保留讨论空间。

<a id="observe"></a>
## 4　怎样判断任务做对了

![Agent 运行和评测矩阵分别采集，按 Run 和 Cell 查询](figures/eval.svg)

从 [Langfuse 的观测模型](https://langfuse.com/docs/observability/data-model)借鉴嵌套调用，从 [Promptfoo 的断言](https://www.promptfoo.dev/docs/configuration/expected-outputs/)借鉴可重复判分。两者在控制台内实现子集，不要求安装外部平台。

- **运行事实**看 PG 和已提交源码。`done` 包含模型解释“用户拒绝了修改”后正常结束的情况。复核用例是否通过看 `checks`，人工判断看 `human`。评分不改变权限和运行状态。
- **定位耗时**先看 Attempt 和等待区间，再展开 generation、tool、review。父节点覆盖子节点，不能累加成总耗时。用量没有上报时标未知。定稿目标是分开显示端到端耗时、等待耗时、已知 Token 与缺失次数。
- **评测**把模板 × 提供商 × 用例展开为最多 24 个 Cell，每格最多 8 条断言。Control 同进程限一批，串行执行，local 请求共用 45 秒超时信号。批次和单元格在生成后一起提交。进程中断会丢失未提交的整批结果。示例 4 格中只有 1 格满足全部断言，得分 0.5 的格仍未通过。

<a id="implementation"></a>
## 5　实现与验收边界

| 能力 | 实现 | 复现 |
| --- | --- | --- |
| 上下文 | 双 BPE 分词器、路由目标预算、头尾裁剪、成对切分、可选模型摘要、保存和复用摘要 | [上下文实验](context-engineering.md)，`npm run experiment -- context` |
| 断点和故障 | 将单步暂停、工具结果和子任务 Span 与检查点指针一起提交。可以模拟首次租约到期 | [故障与恢复测试](../test/cloud/inspection.test.ts)，`npm run experiment -- debug` |
| 计划与并发 | 版本化计划、只读子任务、独立预算、限时、取消与聚合 | [编排](orchestration.md)，`npm run experiment -- team` |
| 记忆 | 回归证据进入候选，确认、撤回、原子更正。可选 Ollama 与 pgvector，词面与向量按名次融合 | [长期记忆](long-memory.md)，`npm run experiment -- recall` |
| 观测与对象故障 | 观测用保存点隔离。源码暂不可读仍展示事件和状态，禁止批准，允许拒绝或取消。超过 32 KiB 的检查器输入转存对象 | `npm run experiment -- debug` |
| 服务与存储 | PostgreSQL、Redis、S3 条件创建、独立双 Worker 和可选原生 OSS | [集成实验](cloud-integration.md)。真实服务单独验证，Docker 编排和真实 OSS 桶需各自验收 |
| 隔离命令 | 逐命令审批、Seatbelt 或 Firecracker、可选目录缓存 | [沙箱部署](sandbox-providers.md)。macOS 可验证 Seatbelt，KVM 与真实 NFS 单独验收 |

### 两条容易写错的修复契约

1. **观测失败不能隐藏业务失败。** [PostgreSQL JSONB 拒绝 U+0000](https://www.postgresql.org/docs/17/datatype-json.html)，JS 按码元切片还可能截断代理对。转换只改观测副本，保留原工具值。参考 [OpenTelemetry 运行时错误处理](https://opentelemetry.io/docs/specs/otel/error-handling/)，对可选 Span 的可恢复错误回滚到保存点，并记录不含原文的缺失原因。不得吞掉整个 `owned` 事务的异常。租约失效、断连、必需事件或评分提交失败仍按原语义处理。收件、模型、工具、复核及评测都要走同一规则。
2. **详情降级不能绕过审批。** Web 丢弃过期源码显示，不把缓存提案当作最新证据。服务端处理批准时也要确认当前快照可读，在事务外读取后，按 `waiting + approval.id + snapshot` 条件更新。读失败返回可重试的 503，状态已变返回 409。拒绝和取消不依赖源码。损坏快照与临时不可用分开报告，不能拿初始示例冒充当前源码。

## 6　验证、升级与回退

- **离线验收**先执行 `npm run check`，再按[运行时课](runtime.md)运行指定实验。离线脚本证明控制流程，不能证明检索提升模型回答质量。用注入的网关检查实际发送内容，并验证撤回、拒绝与跨认领恢复。
- **兼容性**先让旧读取方识别可空源码、新记忆字段与可选的编辑证据，再启用新写入。旧 Run 未记录版本时使用原冻结内容，缺失证据继续采用旧规则。升级先停收件并等待当前持租任务结束，保留等待中的快照。回退先停新写入，保留新增字段与对象；存在撤回记录时禁止回退到会重新召回它们的读取方。
- **发布边界**本机 Lab 通过后可发布教学预览。双 Worker 的并发保证、真实模型效果与更强沙箱按各自实验独立报告。当前无多租户鉴权，不对外开放。原始任务、快照和观测可能包含源码与资料，只用练习数据。
