# 从一次可信的改动出发

后续取舍见 [Lab 与 Cloud 技术方案](technical-plan.md)、[记忆决策](decisions/0001-memory.md)和[沙箱决策](decisions/0002-sandbox.md)。下文保留早期 CLI 调研和服务实验的背景。

目标读者是想读懂 coding agent 的开发者。一个足够小、又能暴露真实工程问题的任务是修复 `sum(2,3)` 返回 -1 的错误。让读者看到工具为什么能执行、进程在哪里跑、崩溃后哪条记录可信，最后用可重复的检查证明文件改对了。

## 沿着工具调用看三个实现

| 项目 | 模型提出改动后发生什么 | 借鉴与取舍 |
|---|---|---|
| Pi | [核心循环](https://github.com/earendil-works/pi/blob/main/packages/agent/src/agent-loop.ts)处理模型回复与工具结果。[运行机制](https://docs.earendil.com/pi/latest/how-pi-works)说明交互、JSON 和 RPC 入口如何复用会话，JSONL 条目通过父标识形成分支。当前 [MCP 文档](https://docs.earendil.com/pi/latest/mcp)已覆盖工具发现。[项目信任](https://docs.earendil.com/pi/latest/security)关系到加载哪些资源。 | 让交互入口和离线用例共用一个循环。保留按需读技能，暂缓树形会话、TUI 和动态插件。 |
| OpenCode | [V2 会话设计](https://github.com/anomalyco/opencode/blob/dev/specs/v2/session.md)约定本地工具产生副作用前先持久化，允许并发执行，再串行发布终态。恢复不承诺外部操作恰好一次。按[权限文档](https://opencode.ai/docs/permissions/)匹配动作和资源，支持 allow / ask / deny。[本地 MCP](https://opencode.ai/docs/mcp-servers/)需要启动进程。 | 采用统一工具入口和执行前记录。V2 是设计契约，不能推断每个发行版都如此实现。本项目用写死的禁止项优先，避免配置次序影响安全。 |
| Codex | [App Server](https://openai.com/index/unlocking-the-codex-harness/)用 thread、turn、item 和事件连接不同客户端。[编排器](https://github.com/openai/codex/blob/main/codex-rs/core/src/tools/orchestrator.rs)协调审批、沙箱选择与失败处理。[系统沙箱](https://openai.com/index/inside-the-codex-sandbox/)约束文件与网络。 | 分开处理授权与隔离，保留 run、step、call 的关联。单机 CLI 省去 RPC 服务，先限定可执行语言。 |

### 还有哪些小项目值得读

[learn-claude-code](https://github.com/shareAI-lab/learn-claude-code)适合逐章拆出 harness 增量，[mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent)适合观察极小循环如何把复杂度交给执行环境。我们的公开示例把同一次改动做成成功、拒绝、重复、断点四类实验。读者可更换模型，继续使用同一组行为断言。

## 本机 CLI 的模块选型

| 问题 | 主流方案与关键差异 | 第一版决定与升级条件 |
|---|---|---|
| 谁控制下一步 | [AI SDK](https://ai-sdk.dev/docs/agents/loop-control)提供停止条件；[LangGraph](https://docs.langchain.com/oss/javascript/langgraph/persistence)持久化图状态；[Temporal](https://github.com/temporalio/temporal)适合长寿命工作流 | 显式 TS 循环，便于读出扣费点和故障窗口。引入跨机等待、重试、租约后再评估编排器。 |
| 模型如何提议工具 | [Ollama](https://docs.ollama.com/capabilities/tool-calling)支持原生 tool_calls；[OpenAI](https://developers.openai.com/api/docs/guides/function-calling/)区分调用和结果 | 离线脚本、本地 Ollama 与 OpenAI 兼容网关，工具输入统一用 Zod 校验。内部保留调用 ID，在协议适配处转换。 |
| 暂存、恢复和记忆 | [Pi](https://docs.earendil.com/pi/latest/how-pi-works)使用会话文件；[LangGraph](https://docs.langchain.com/oss/javascript/langgraph/persistence)区分 thread checkpoint 与 store；[Mem0](https://github.com/mem0ai/mem0)提供独立记忆层 | 一个本地 SQLite，当前 run 用检查点，跨 run 只使用人显式写入的项目便签。召回评测证明有价值后再加索引和向量库。 |
| 控制上下文 | [Agent Skills](https://agentskills.io/specification)要求描述、名称等元数据；[AGENTS.md](https://github.com/agentsmd/agents.md)承载项目常驻约定 | 启动只向模型列出技能摘要，正文走工具。上下文按完整调用组裁剪，持久记录不随裁剪丢失。 |
| 权限和扩展 | [MCP 规范](https://modelcontextprotocol.io/specification/2025-11-25/server/tools)区分发现、调用；[传输](https://modelcontextprotocol.io/specification/latest/basic/transports)有 stdio 和 Streamable HTTP；[OPA](https://github.com/open-policy-agent/opa)可独立管理策略 | 固定一个受信 stdio Server，模型不能选命令、参数模板或地址。白名单以外的工具拒绝。规则增至多团队共享时再考虑策略服务。 |
| 执行哪些代码 | [QuickJS WASM](https://github.com/justjake/quickjs-emscripten)适合仅计算；[srt](https://github.com/anthropics/sandbox-runtime)可用平台原语约束进程；[Firecracker](https://github.com/firecracker-microvm/firecracker)需要 Linux/KVM；[E2B](https://github.com/e2b-dev/E2B)引入外部服务 | 只给新建的 JS 客体传源代码，限制时间、栈与堆。要运行 npm test 或任意 MCP 程序，先增加进程级文件和网络隔离与拒绝测试。[Node 权限开关](https://nodejs.org/api/permissions.html)自身不足以隔离恶意宿主代码。 |
| 如何找错和量化 | [OpenTelemetry](https://opentelemetry.io/docs/specs/semconv/gen-ai/gen-ai-agent-spans/)统一语义；[Langfuse](https://github.com/langfuse/langfuse)和 [Phoenix](https://github.com/Arize-ai/phoenix)便于排查；[Promptfoo](https://github.com/promptfoo/promptfoo)做配置化对比 | 本地元数据 Trace 配确定性用例。真实模型多次运行后再比较任务成功率、重复成功率、耗时、成本与越权次数。 |

## 服务篇增加的取舍

| 要读懂的工程问题 | 可参考的实现或契约 | 本项目实验 |
|---|---|---|
| 怎么避免两个执行者同时选中同一任务 | [PostgreSQL 行锁与 SKIP LOCKED](https://www.postgresql.org/docs/17/sql-select.html#SQL-FOR-UPDATE-SHARE) · [PGlite](https://pglite.dev/docs/) | SQL 短事务认领，epoch 防止旧提交。Lab 共用一条数据库连接，多进程并发在 Cloud 验证 |
| 通知丢失会发生什么 | [Redis Pub/Sub](https://redis.io/docs/latest/develop/pubsub/) · [Streams](https://redis.io/docs/latest/develop/data-types/streams/) | Pub/Sub 唤醒与发即时文本，短期 Stream 供观察，数据库保留可重放事件 |
| 大快照如何发布 | [SeaweedFS 4.59](https://github.com/seaweedfs/seaweedfs/releases/tag/4.59) · [S3 条件写](https://docs.aws.amazon.com/AmazonS3/latest/userguide/conditional-writes.html) | 每次用新对象键，写完后校验租约并提交指针。小文件模式用排他创建 |
| 如何找到慢调用和错误输出 | [Jaeger UI](https://github.com/jaegertracing/jaeger-ui) · [Phoenix](https://github.com/Arize-ai/phoenix) · [Langfuse 观测数据模型](https://langfuse.com/docs/observability/data-model)与[人工打分](https://langfuse.com/docs/evaluation/evaluation-methods/scores-via-ui) | 从列表进入树形时间瀑布，点选一个 Span 看输入输出。等待审批单独画，自动分与人工分分开存 |
| 如何对比提示 | [Promptfoo 配置](https://www.promptfoo.dev/docs/configuration/guide/)与[断言](https://www.promptfoo.dev/docs/configuration/expected-outputs/) | 只支持字符串变量、白名单提供商、四种确定性断言。每格独立生成 Trace，禁止执行配置中的代码 |

进入[服务篇](cloud.md)或打开[交互拓扑](../web/topology.html)。下表包含两章的参考项目，第一章交互图保留本机模块的子集。

## GitHub 热度快照

2026-12-28 通过 GitHub 公共 REST API 逐仓获取 [stargazers_count](https://docs.github.com/en/rest/repos/repos#get-a-repository)，按仓库原名列出。Star 衡量关注度，无法证明活跃用户、安全性或某组件的采用率。单仓多包共用计数，不相加。协议以官方规范为准；小型绑定库即使热度较低也列出。Daytona 所列仓库已归档，保留这一行展示只按星数选型的风险。

| 领域 | 仓库 | Stars | 关注点 |
|---|---|---:|---|
| 存储 | [postgres/postgres](https://github.com/postgres/postgres) | 23,389 | PostgreSQL 源码镜像 |
| 存储 | [electric-sql/pglite](https://github.com/electric-sql/pglite) | 16,489 | 进程内 PostgreSQL |
| 驱动 | [brianc/node-postgres](https://github.com/brianc/node-postgres) | 13,265 | Lab 与 Cloud 共用 SQL |
| 热数据 | [redis/redis](https://github.com/redis/redis) | 78,166 | 通知与临时流 |
| 驱动 | [redis/ioredis](https://github.com/redis/ioredis) | 15,376 | Redis 发布和订阅连接 |
| 对象存储 | [seaweedfs/seaweedfs](https://github.com/seaweedfs/seaweedfs) | 36,799 | 单机 S3 兼容服务 |
| 可观测性 | [jaegertracing/jaeger-ui](https://github.com/jaegertracing/jaeger-ui) | 1,556 | 瀑布图交互 |
| 编码代理 | [earendil-works/pi](https://github.com/earendil-works/pi) | 130,058 | 小内核、可扩展外壳 |
| 编码代理 | [anomalyco/opencode](https://github.com/anomalyco/opencode) | 236,978 | 会话服务、资源级权限 |
| 编码代理 | [openai/codex](https://github.com/openai/codex) | 140,335 | 工具编排与平台沙箱 |
| 编码代理 | [Aider-AI/aider](https://github.com/Aider-AI/aider) | 50,631 | 代码编辑、Git 协作 |
| 教学实现 | [shareAI-lab/learn-claude-code](https://github.com/shareAI-lab/learn-claude-code) | 82,097 | 分步教学，便于比较每步增加的复杂度 |
| 轻量助手 | [HKUDS/nanobot](https://github.com/HKUDS/nanobot) | 51,040 | 多渠道轻量助手 |
| 运行循环 | [openai/openai-agents-js](https://github.com/openai/openai-agents-js) | 4,171 | Agents SDK 的运行器与交接 |
| 模型接入 | [vercel/ai](https://github.com/vercel/ai) | 28,761 | TS 多提供商适配 |
| 持久化 | [langchain-ai/langgraph](https://github.com/langchain-ai/langgraph) | 46,884 | 图状态与检查点，星数为主仓 |
| 持久化 | [temporalio/temporal](https://github.com/temporalio/temporal) | 25,315 | 跨 Worker 持久执行 |
| 工具契约 | [colinhacks/zod](https://github.com/colinhacks/zod) | 44,730 | 参数校验与类型推导 |
| MCP | [modelcontextprotocol/typescript-sdk](https://github.com/modelcontextprotocol/typescript-sdk) | 14,010 | 官方 TS 客户端和服务端 |
| Skills | [agentskills/agentskills](https://github.com/agentskills/agentskills) | 28,474 | 开放格式与指南 |
| Skills | [anthropics/skills](https://github.com/anthropics/skills) | 212,884 | 示例集合，复用前逐项读许可 |
| 进程隔离 | [anthropics/sandbox-runtime](https://github.com/anthropics/sandbox-runtime) | 8,646 | macOS / Linux 进程封装 |
| 进程隔离 | [containers/bubblewrap](https://github.com/containers/bubblewrap) | 10,129 | Linux 用户命名空间工具 |
| 虚拟机 | [firecracker-microvm/firecracker](https://github.com/firecracker-microvm/firecracker) | 38,757 | KVM microVM |
| 云沙箱 | [e2b-dev/E2B](https://github.com/e2b-dev/E2B) | 15,397 | 托管隔离环境 |
| 云沙箱 | [daytonaio/daytona](https://github.com/daytonaio/daytona) | 71,045 | 此仓库已归档，仅作历史样本 |
| 记忆 | [mem0ai/mem0](https://github.com/mem0ai/mem0) | 71,060 | 跨会话提取与召回 |
| 记忆 | [letta-ai/letta](https://github.com/letta-ai/letta) | 25,849 | 有状态 Agent |
| 可观测性 | [langfuse/langfuse](https://github.com/langfuse/langfuse) | 39,130 | Trace 和数据集 |
| 可观测性 | [Arize-ai/phoenix](https://github.com/Arize-ai/phoenix) | 12,833 | 追踪、评估与实验 |
| 可观测性 | [open-telemetry/opentelemetry-js](https://github.com/open-telemetry/opentelemetry-js) | 3,573 | 标准化埋点和导出 |
| 评测 | [promptfoo/promptfoo](https://github.com/promptfoo/promptfoo) | 28,934 | 声明式回归评测 |
| 策略 | [open-policy-agent/opa](https://github.com/open-policy-agent/opa) | 12,652 | 外置策略判断 |
| JS 沙箱 | [justjake/quickjs-emscripten](https://github.com/justjake/quickjs-emscripten) | 1,757 | QuickJS 的 WASM 绑定 |
| JS 引擎 | [bellard/quickjs](https://github.com/bellard/quickjs) | 11,220 | 嵌入式 JS 引擎源码 |
| 项目指令 | [agentsmd/agents.md](https://github.com/agentsmd/agents.md) | 26,244 | 项目级常驻指令约定 |
| 教学实现 | [SWE-agent/mini-swe-agent](https://github.com/SWE-agent/mini-swe-agent) | 10,961 | 极简编码循环和可替换执行环境 |

[交互图](./architecture.html) · [技术方案](./design.md)
