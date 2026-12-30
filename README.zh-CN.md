<div align="center">

# Tiny Agent

**轻量级、持久化、全链路可观测的 TypeScript Agent Runtime。**

API Server / Worker 解耦 · PostgreSQL 租约与 `lease_version` 栅栏 · 不可变 S3/OSS 检查点 · 分层沙箱与隔离验证 · 确定性上下文与运行预算 · 端到端观测与编码评测

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17%20%2F%20PGlite-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | 简体中文

</div>

---

Tiny Agent 是基于 Node.js 24 与 TypeScript 构建的紧凑型、面向生产范式的 AI Agent 运行时。不同于把全部状态耦合在单次 HTTP 请求循环里的脆弱脚本，它将无状态 **API Server**（[src/api/server.ts](src/api/server.ts)，`createApiServer`）与可水平扩展的 **Worker** 执行进程（[src/worker/worker.ts](src/worker/worker.ts)，`startWorker`）彻底解耦，通过统一入口（[src/entrypoints/start.ts](src/entrypoints/start.ts)：`dev | api | worker`）仅划分两套运行环境：**`dev`**（内嵌 PGlite + 本地对象存储）与 **`prod`/`docker`**（PostgreSQL + S3/OSS + Redis）——以精炼清晰的代码实现崩溃接管、人工审批（HITL）、Git 式会话撤销、多文件隔离验证与自主纠错、统一运行预算及步级可观测性。

## 系统架构

<p align="center">
  <img src="docs/figures/architecture-overview.zh-CN.svg" alt="Tiny Agent API Server、状态枢纽与执行面解耦架构" width="100%" />
</p>

- **API Server 与 Worker 零直连 RPC** — 服务端与执行进程之间无直接网络调用；所有状态协调收敛在 PostgreSQL，大体积检查点卸载至 S3 / OSS，Redis 仅承担可无损降级的低延迟加速通道。
- **PostgreSQL 作为唯一真相源（SSOT）** — 共 18 张核心数据表（`runs`、`run_leases`、`model_calls`、`run_events`、`stored_objects`、`shared_note`、`sessions`、`project_prompts`、`knowledge_docs`、`memory_evidence`、`runtime_config`、`debug_frames`、`debug_controls`、`trace_spans`、`trace_scores`、`eval_batches`、`eval_results`、`child_runs`；定义见 [src/infra/schema.sql](src/infra/schema.sql)、[src/domains/memory/knowledge.ts](src/domains/memory/knowledge.ts) 与 [src/domains/memory/long-memory.ts](src/domains/memory/long-memory.ts)）。统一管理任务状态机、`Idempotency-Key` 幂等收件、单会话并发互斥锁、带部分索引（Partial Index）的 `FOR UPDATE SKIP LOCKED` 队列认领、单调递增的 `lease_version` 栅栏令牌、`lease_expires_at`、`steps_used`、`checkpoint_path`、预算、事件流、Trace 与子 Agent 持久化结果。
- **不可变对象检查点（S3 / 阿里云 OSS / 本地目录）** — 每一步将 `Checkpoint = { loopState, files }`（项目与演示模式统一使用 `files` 工作区）经 gzip 压缩写入唯一随机路径 `checkpoints/<runId>/<leaseVersion>/<uuid>.json.gz`，并强制启用防覆盖保护（`IfNoneMatch: *` / `x-oss-forbid-overwrite: true`）；超过 32 KiB 的单步模型输入自动卸载归档至 `model-inputs/<runId>/<leaseVersion>/<uuid>.json.gz`，孤儿对象经 `stored_objects` 追踪后由后台安全回收。
- **可无损降级的 Redis 加速层** — 通过 Pub/Sub（[src/infra/event-bus.ts](src/infra/event-bus.ts)）实现毫秒级 Worker 唤醒、实时取消中断与跨进程文本/思考流式增量转发（逐字增量不落库）；Redis 宕机时，Worker 与 SSE 自动退回 PostgreSQL 轮询，任务照常收敛完成。

### 持久化执行、断点交接与防脑裂

<p align="center">
  <img src="docs/figures/worker-lifecycle.zh-CN.svg" alt="Worker 调度、审批断点交接与僵尸 Worker 栅栏拦截" width="100%" />
</p>

1. **重 I/O 全程置于事务外**：模型请求、沙箱调用与对象上传绝不占用数据库长事务。
2. **先扣预算 + `lease_version` 栅栏防脑裂**：每次认领都会递增 `lease_version` 并获得可续期租约（`lease_expires_at`，15s TTL / 5s 心跳）。`commitCheckpoint()` 切换 `checkpoint_path` 与 `steps_used` 前，短事务 `withLease()` 强校验 `(id, lease_version, status='running', lease_expires_at > clock_timestamp())`，彻底拦截过期僵尸 Worker 覆盖新进度。
3. **零占用的 HITL 人工审批**：命中写入或受控工具（`edit_file`、`write_file`、`delete_file`、`rename_file`、`run_shell` 等）审批时，Worker 先将 `loopState.pendingToolCall` 写入不可变 `Checkpoint`，随后将状态置为 `waiting` 并立即释放租约退出；用户批准后，任意可用 Worker 校验检查点与提案一致后直接从断点续跑，不重复消耗 LLM 决策。
4. **多槽位并发、统一预算与优雅停机**：Worker 支持可配置并发槽位（`TINY_WORKER_CONCURRENCY`）、带随机抖动（Jitter）的兜底轮询、上传前租约余量守卫、覆盖父运行与 `child_runs` 的统一 `RunBudget`（`maxTotalCalls`、`maxTotalTokens`、`maxWallMs`），以及收到 `SIGINT`/`SIGTERM` 后的主动租约让渡（`requeue`）。

---

## 核心能力

| 能力模块 | 实现亮点 | 核心源码 |
| :--- | :--- | :--- |
| **可恢复运行时内核与自主纠错** | `runAgentLoop()`（`LoopState`）支持 `pendingToolCall` 断点恢复、步数与统一 `RunBudget` 硬预算（调用次数 / Token / 墙钟时长）、同参熔断、无新证据停滞检测，以及 `beforeFinish` 独立验证失败后的自主纠错（最多 2 轮修复） | [src/core/runtime.ts](src/core/runtime.ts) · [src/core/budget.ts](src/core/budget.ts) · [src/domains/project/verify.ts](src/domains/project/verify.ts) |
| **确定性上下文引擎** | 精确 Token 预算（`o200k_base` / `cl100k_base` / `utf8`）、`fitContextToBudget()` 与 `buildModelInput()`，多级渐进降载（项目参考 → 旧思考块 → RAG 检索 → 旧工具输出微压缩 → 保留尾部 + 检查点级摘要缓存） | [src/core/context.ts](src/core/context.ts) |
| **模型网关与路由降级** | 统一适配 Ollama 与 OpenAI 兼容流式协议、工具参数完整拼装与 Zod 校验、仅在明确 `429`/`503` 时切备用路由并自动收窄窗口预算 | [src/llm/gateway.ts](src/llm/gateway.ts) · [src/llm/router.ts](src/llm/router.ts) |
| **多层隔离沙箱与项目验证** | 按需拉起清空环境变量的 `tool-process` 并通过 `createLeaseSandbox` 强绑定 `(runId, leaseVersion, sandboxId)`；MCP stdio + QuickJS WASM 单文件检查（`js-check-client.ts`）；基于 macOS Seatbelt / Linux Bubblewrap + Node `--permission` 的隔离 `run_project_check`（`test` / `typecheck` / `syntax`）；可选 Seatbelt / Bubblewrap / Firecracker Shell 沙箱 | [src/sandbox/lease-sandbox.ts](src/sandbox/lease-sandbox.ts) · [src/sandbox/tool-process.ts](src/sandbox/tool-process.ts) · [src/sandbox/js-check-client.ts](src/sandbox/js-check-client.ts) · [src/sandbox/project-check.ts](src/sandbox/project-check.ts) · [src/sandbox/shell-sandbox.ts](src/sandbox/shell-sandbox.ts) |
| **项目工具与子 Agent 编排** | 完整项目文件工具（`list_files`、`read_file`、`search_files`、`edit_file`、`write_file`、`delete_file`、`rename_file`、`diff_files`）、带版本控制的结构化 `update_plan`，以及只读 `delegate_agents`（结果与开销持久化至 PostgreSQL `child_runs` 并计入统一 `RunBudget`） | [src/domains/project/files.ts](src/domains/project/files.ts) · [src/core/subagents/subagents.ts](src/core/subagents/subagents.ts) · [src/core/subagents/schema.ts](src/core/subagents/schema.ts) |
| **Git 式会话版本控制** | 递归父链追溯对话历史、通过独立验证后才原子推进会话头指针（`published`）、非破坏性 `undo` 保留可审计分支 | [src/infra/sessions.ts](src/infra/sessions.ts) · [src/infra/db.ts](src/infra/db.ts) |
| **混合记忆与防注入隔离** | 审核制知识检索、关键词 + 向量/pgvector 长期记忆（`knowledge_docs`、`memory_evidence`）；项目文件与 `AGENTS.md` / `MEMORY.md` / `SKILL.md` 严格降权为不可信数据 | [src/domains/memory/long-memory.ts](src/domains/memory/long-memory.ts) · [src/domains/project/guidance.ts](src/domains/project/guidance.ts) |
| **全链路观测与编码评测** | 运行透视面板（`#flow`）、Three.js 步级断点调试器（`#debug`）、Trace 瀑布图（`#traces`）、YAML 评测矩阵（`#eval`），以及真实多文件编码评测（`npm run eval:agent`，评测端独立持有不可变测试基线，统计 pass@1 / pass@k、自主纠错与虚假声明拦截） | [src/observability/trace.ts](src/observability/trace.ts) · [src/observability/debug.ts](src/observability/debug.ts) · [src/observability/evals.ts](src/observability/evals.ts) · [src/observability/agent-eval.ts](src/observability/agent-eval.ts) |

---

## 目录结构

```text
tiny-agent/
├── src/
│   ├── entrypoints/      # 进程入口：服务端统一入口（start.ts：dev | api | worker）与本地 CLI（cli.ts）
│   ├── api/              # 无状态 HTTP/SSE API Server（server.ts、observe.ts）
│   ├── worker/           # 多槽位并发 Worker 执行器、租约心跳、独立验证与优雅停机让渡（worker.ts）
│   ├── cli/              # 本地 CLI 的 SQLite 存储（sqlite-store.ts）与工作区封装（workspace.ts）
│   ├── core/             # 纯 Agent 内核：runAgentLoop、RunBudget、上下文预算压缩、工具契约、subagents/
│   ├── llm/              # 模型网关、Ollama / OpenAI 流式解码、思考块拆分与多路由降级
│   ├── sandbox/          # lease-sandbox、tool-process、js-check-client/server、project-check、shell-sandbox、bwrap、seatbelt、firecracker
│   ├── infra/            # schema.sql（18 张表）、db、transaction、bootstrap、object-store、oss、checkpoints、event-bus、sessions、settings
│   ├── observability/    # trace、debug、flow、inspection、context-preview、eval-suite、evals、agent-eval
│   └── domains/          # 模块化业务域：project/（files、guidance、path、verify）、memory/（knowledge、long-memory）、demo/（verify-sum）
├── web/                  # 控制台前端（HTML 入口、styles/、scripts/）
├── test/                 # 单元与集成测试，按架构分层镜像组织（core/llm/sandbox/cloud/domains）
├── eval/                 # 确定性行为评测与真实编码任务评测（repair.test.ts、coding-tasks.test.ts、suite.yaml）
├── infra/
│   ├── docker/           # Docker Compose 封装、S3 探活与对象条件写校验、集群验收
│   └── sandbox/          # Firecracker 镜像构建、Guest 代理与 systemd 单元
├── scripts/              # 集群验收、实机模型检查、编码评测 CLI（agent-eval.ts）与 20 项可复现故障实验
├── skills/               # 内置 Agent 技能（fix-js/）
└── docs/                 # 架构文档、零基础教程（docs/beginner/）、ADR 决策记录与矢量图
```

---

## 快速开始

需要 **Node.js 24+**。

### 1. 本地开发模式（`dev`，零外部依赖）

一条命令拉起 API Server、Worker、内嵌 PGlite、本地对象存储目录（`TINY_DEV_DIR`）与 `tool-process`：

```sh
npm ci --ignore-scripts

# 拉取支持工具调用的本地 Ollama 模型（默认 qwen3:4b-instruct）
ollama pull qwen3:4b-instruct
npm run dev
```

访问 `http://127.0.0.1:4317` 即可使用控制台（`#runs`）、运行透视（`#flow`）、Trace 瀑布图（`#traces`）、评测矩阵（`#eval`）、三维单步调试器（`#debug`）与内置零基础教程（`#learn`）。

常用环境变量：
- `TINY_DEV_DIR` — 自定义本地 PGlite 与对象存储目录（默认 `~/.local/state/tiny-agent/dev`）
- `TINY_DEV_REDIS=redis-server` — 通过 Unix Socket 挂载临时本地 Redis
- `TINY_MODEL=openai:<model-id>` — 连接 OpenAI 兼容推理服务（`OPENAI_BASE_URL`，默认 `http://127.0.0.1:1234`；连接云端 HTTPS API 时配置 `TINY_LLM_ALLOW_HOSTS=api.openai.com` 与 `OPENAI_API_KEY`）
- `TINY_MODEL=route:<name>` 配合 `TINY_ROUTES` — 配置有序降级路由，内置候选冷却熔断、`Retry-After` 退避及思考块策略（`reasoningEffort`、`think`、`interleavedThinking`、`thinkTagMode`，详见 [ADR 0005](docs/decisions/0005-model-gateway.md)）
- `TINY_LLM_TTFT_MS` / `TINY_LLM_IDLE_MS` / `TINY_LLM_TIMEOUT_MS` — 分别控制首字超时（默认 `30000`）、流式字间空闲超时（`15000`）与总超时上限（`300000`）
- `TINY_MODEL=mock` — 无需真实 LLM，使用确定性 mock 决策脚本运行全套基础设施链路
- `TINY_SANDBOX_PROVIDER=seatbelt|bwrap|firecracker` — 显式开启隔离 `run_shell`（`seatbelt` 与 `bwrap` 同时支持单文件与多文件项目工作区；`run_project_check` 在 macOS 自动使用 Seatbelt、在 Linux 自动使用 Bubblewrap）

### 2. 多进程生产 / Docker 集群模式（`prod` / `docker`）

一键启动 PostgreSQL 17、SeaweedFS（S3）、Redis 7.4、无状态 `api` 节点与 2 个并发 `worker` 副本（Worker 容器内置 Bubblewrap 隔离）：

```sh
npm run docker                 # 启动集群并映射到 127.0.0.1:4317（支持 TINY_DOCKER_PORT / TINY_DOCKER_SECRET）
npm run docker -- status       # 查看容器运行状态
npm run docker -- redis-off    # 验证 Redis 宕机后的无损降级
npm run docker -- redis-on     # 恢复 Redis 低延迟通道
npm run docker -- down         # 停止集群（保留数据卷）
```

脱离 Compose 的独立多进程启动方式（`api` / `worker` 角色未设置 `TINY_MODEL` 时默认 `mock`）：

```sh
# 启动 API Server
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... npm run api

# 启动 Worker 副本（支持 TINY_OBJECTS=oss 切换阿里云 OSS；TINY_WORKER_CONCURRENCY 默认为 4）
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... TINY_WORKER_CONCURRENCY=8 npm run worker
```

### 3. 本地 CLI

```sh
npm run demo                                                  # 离线 mock 工具循环端到端自检
npm start -- run ./example "$MODEL" "Fix sum.js and verify"   # 对本地目录运行（终端交互审批）
npm start -- resume ./example "$RUN_ID"                       # 恢复被中断的任务
npm start -- trace ./example "$RUN_ID"                        # 打印脱敏后的元数据轨迹
```

---

## 验证、评测与故障注入实验

```sh
npm run check                        # 类型检查、浏览器 JS 语法检查、单元/集成测试与确定性行为评测
npm run docker:check                 # 完整 Docker Compose 集群验收（含节点故障转移与 Redis 断连）
npm run agent:check                  # 本地真实模型端到端验收（编辑、校验、撤销）
npm run eval:agent                   # 多文件真实模型编码评测（例如 TINY_MODEL=qwen3:4b-instruct npm run eval:agent -- --trials=2）
npm run experiment                   # 查看全部 20 项故障与不变式实验
npm run experiment -- zombie-worker  # 验证 lease_version 栅栏拒绝僵尸 Worker 写入
npm run experiment -- handoff        # 验证跨 Worker 审批与断点接管
npm run experiment -- object-failure # 验证对象存储异常时的指针原子安全性
```

---

## 技术文档

- **零基础入门教程**：[6 课上手路线](docs/beginner/README.md) · 也可在控制台 `/#learn` 直接阅读
- **架构与设计**：[技术方案](docs/technical-plan.md) · [分布式服务与接口规范](docs/cloud.md) · [外部存储集成（PG / Redis / S3 / OSS）](docs/cloud-integration.md) · [上下文工程](docs/context-engineering.md) · [运行透视与观测](docs/live-flow.md)
- **核心子系统**：[运行时循环与护栏](docs/runtime.md) · [沙箱后端（Seatbelt / Bubblewrap / Firecracker）](docs/sandbox-providers.md) · [计划与子 Agent 编排](docs/orchestration.md) · [长期记忆与混合检索](docs/long-memory.md) · [项目工作区](docs/project.md)
- **架构决策记录（ADR）**：[记忆模型](docs/decisions/0001-memory.md) · [沙箱安全](docs/decisions/0002-sandbox.md) · [会话工作区](docs/decisions/0003-session-workspace.md) · [沙箱生命周期](docs/decisions/0004-sandbox-lifecycle.md) · [模型网关](docs/decisions/0005-model-gateway.md)

---

## 安全与部署边界

- 定位为单租户 / 自托管运行时，未内置多租户账号与公网鉴权；请绑定回环地址或置于内网网关之后使用，切勿直接暴露到公网。
- 项目源码、`AGENTS.md`、`MEMORY.md`、技能文档与检索资料均严格作为不可信数据注入，无法授予工具权限或绕过人工审批。
- 工作区导入强制执行路径校验（拒绝隐藏路径、符号链接、硬链接、敏感凭据文件）与 UTF-8 配额上限（最多 200 个文件、单文件 256 KiB、总量 2 MiB）。

## 许可证

本项目由 [@iamroylim](https://github.com/iamroylim) 基于 [MIT 许可证](LICENSE) 开源。
