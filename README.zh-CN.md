<div align="center">

# Tiny Agent

**轻量级、持久化、全链路可观测的 TypeScript Agent Runtime。**

控制面 / 执行面解耦 · PostgreSQL 租约与 `epoch` 栅栏 · 不可变 S3/OSS 检查点 · 分层沙箱隔离 · 确定性上下文预算 · 端到端观测与评测

[![Node.js](https://img.shields.io/badge/Node.js-24%2B-339933?logo=node.js&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![PostgreSQL](https://img.shields.io/badge/PostgreSQL-17%20%2F%20PGlite-4169E1?logo=postgresql&logoColor=white)](https://www.postgresql.org/)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

[English](README.md) | 简体中文

</div>

---

Tiny Agent 是基于 Node.js 24 与 TypeScript 构建的紧凑型、面向生产范式的 AI Agent 运行时。不同于把全部状态耦合在单次 HTTP 请求循环里的脆弱脚本，它将无状态**控制面（Control Plane）**与可水平扩展的**执行面（Worker）**彻底解耦——以精炼清晰的代码实现崩溃接管、人工审批（HITL）、Git 式会话撤销、多层沙箱隔离与步级可观测性。

## 系统架构

<p align="center">
  <img src="docs/figures/architecture-overview.zh-CN.svg" alt="Tiny Agent 控制面、状态枢纽与执行面解耦架构" width="100%" />
</p>

- **Control 与 Worker 零直连 RPC** — 控制面与执行面之间无直接网络调用；所有状态协调收敛在 PostgreSQL，大体积快照卸载至 S3 / OSS，Redis 仅承担可无损降级的低延迟加速通道。
- **PostgreSQL 作为唯一真相源（SSOT）** — 统一管理任务状态机、`Idempotency-Key` 幂等收件、单会话并发互斥锁、带部分索引（Partial Index）的 `FOR UPDATE SKIP LOCKED` 队列认领、单调递增的 `epoch` 栅栏令牌、步数预算、事件流与 Trace。
- **不可变对象检查点（S3 / 阿里云 OSS / 本地目录）** — 每一步将运行态与工作区副本经 gzip 压缩写入唯一随机键，并强制启用防覆盖保护（`IfNoneMatch: *` / `x-oss-forbid-overwrite: true`）；超过 32 KiB 的单步模型输入自动卸载归档，孤儿对象由后台安全回收。
- **可无损降级的 Redis 加速层** — 通过 Pub/Sub 实现毫秒级 Worker 唤醒、实时取消中断与跨进程流式 Token 转发（逐字增量不落库）；Redis 宕机时，Worker 与 SSE 自动退回 PostgreSQL 轮询，任务照常收敛完成。

### 持久化执行、断点交接与防脑裂

<p align="center">
  <img src="docs/figures/worker-lifecycle.zh-CN.svg" alt="Worker 调度、审批断点交接与僵尸 Worker 栅栏拦截" width="100%" />
</p>

1. **重 I/O 全程置于事务外**：模型请求、沙箱调用与对象上传绝不占用数据库长事务。
2. **先扣预算 + `epoch` 栅栏防脑裂**：每次认领都会递增 `epoch` 并获得可续期租约（15s TTL / 5s 心跳）。切换快照指针前，短事务 `owned()` 强校验 `(id, epoch, status='running', lease_until > clock_timestamp())`，彻底拦截过期僵尸 Worker 覆盖新进度。
3. **零占用的 HITL 人工审批**：命中敏感操作审批时，Worker 先将 `run.pending` 写入不可变快照，随后将状态置为 `waiting` 并立即释放租约退出；用户批准后，任意可用 Worker 校验快照与提案一致后直接从断点续跑，不重复消耗 LLM 决策。
4. **多槽位并发与优雅停机**：Worker 支持可配置并发槽位（`TINY_WORKER_CONCURRENCY`）、带随机抖动（Jitter）的兜底轮询、上传前租约余量守卫，以及收到 `SIGINT`/`SIGTERM` 后的主动租约让渡（`requeue`）。

---

## 核心能力

| 能力模块 | 实现亮点 | 核心源码 |
| :--- | :--- | :--- |
| **可恢复运行时内核** | `pending` 断点恢复、步数硬预算、同参签名熔断（`repeatLimit`）、无新证据停滞熔断（`stallLimit`） | [src/core/runtime.ts](src/core/runtime.ts) |
| **确定性上下文引擎** | 精确 Token 预算（`o200k_base` / `cl100k_base` / `utf8`），4 级渐进降载（项目参考 → RAG 检索 → 旧工具输出微压缩 → 保留尾部 + 快照级摘要缓存） | [src/core/context.ts](src/core/context.ts) |
| **模型网关与路由降级** | 统一适配 Ollama 与 OpenAI 兼容流式协议、工具参数完整拼装与 Zod 校验、仅在明确 `429`/`503` 时切备用路由并自动收窄窗口预算 | [src/llm/gateway.ts](src/llm/gateway.ts) · [src/llm/router.ts](src/llm/router.ts) |
| **多层隔离沙箱** | 按需拉起清空环境变量的 `envd` 子进程并强绑定 `(runId, epoch, sandboxId)`；MCP stdio + QuickJS WASM 校验；可选 macOS Seatbelt 与 Linux Firecracker MicroVM | [src/sandbox/binding.ts](src/sandbox/binding.ts) · [src/sandbox/envd.ts](src/sandbox/envd.ts) · [src/sandbox/index.ts](src/sandbox/index.ts) |
| **Git 式会话版本控制** | 递归父链追溯对话历史、发布时原子推进会话头指针、非破坏性 `undo` 保留可审计分支 | [src/control/sessions.ts](src/control/sessions.ts) · [src/infra/db.ts](src/infra/db.ts) |
| **混合记忆与防注入隔离** | 审核制知识检索、关键词 + 向量/pgvector 长期记忆；项目文件与 `AGENTS.md` / `MEMORY.md` / `SKILL.md` 严格降权为不可信数据 | [src/domains/memory/long-memory.ts](src/domains/memory/long-memory.ts) · [src/domains/project/guidance.ts](src/domains/project/guidance.ts) |
| **全链路观测与评测** | 运行透视面板（消息 / Worker / 沙箱 / PG / Redis / OSS / 窗口）、Three.js 步级断点调试器、Trace 瀑布图与 YAML 评测矩阵 | [src/observability/trace.ts](src/observability/trace.ts) · [src/observability/debug.ts](src/observability/debug.ts) · [src/observability/evals.ts](src/observability/evals.ts) |

---

## 目录结构

```text
tiny-agent/
├── src/
│   ├── entrypoints/      # 进程入口：服务端统一入口（lab / control / worker）与本地 CLI
│   ├── core/             # 纯 Agent 内核：runLoop 状态机、上下文预算压缩、工具契约、多 Agent 编排
│   ├── llm/              # 模型网关、Ollama / OpenAI 流式解码与多路由降级
│   ├── sandbox/          # 一次性 envd 沙箱、epoch 绑定、MCP/QuickJS、Seatbelt/Firecracker
│   ├── infra/            # PostgreSQL 状态机与租约、S3/OSS 不可变快照、Redis 总线与环境装配
│   ├── control/          # 无状态 HTTP/SSE 控制面、会话版本链、运行配置与管理接口
│   ├── worker/           # 多槽位并发 Worker 执行器、租约心跳与优雅停机让渡
│   ├── observability/    # Trace、运行透视、三维调试器、上下文模拟与评测执行器
│   └── domains/          # 模块化业务域：项目工作区与引导、记忆与知识库、个人日程助手
├── web/                  # 控制台前端（HTML 入口、styles/、scripts/）
├── test/                 # 160+ 单元与集成测试，按架构分层镜像组织（core/llm/sandbox/cloud/domains）
├── eval/                 # 确定性行为评测与 YAML 断言套件
├── infra/                # Docker Compose 辅助脚本、S3 探活与 Firecracker 宿主机配置
├── scripts/              # 集群验收、端到端模型检查与 20 项可复现故障实验
├── skills/               # 内置 Agent 技能
└── docs/                 # 架构文档、ADR 决策记录、矢量图与运维指南
```

---

## 快速开始

需要 **Node.js 24+**。

### 1. 本地内嵌模式（零外部依赖）

一条命令拉起 Control、Worker、内嵌 PGlite、本地对象存储目录与 `envd`：

```sh
npm ci --ignore-scripts

# 拉取支持工具调用的本地 Ollama 模型（默认 qwen3:4b-instruct）
ollama pull qwen3:4b-instruct
npm run lab
```

访问 `http://127.0.0.1:4317` 即可使用控制台、运行透视（`/#flow`）、Trace 瀑布图（`/#traces`）、评测矩阵（`/#eval`）与三维单步调试器（`/#debug`）。

常用环境变量：
- `TINY_MODEL=openai:<model-id>` — 连接 OpenAI 兼容推理服务（`OPENAI_BASE_URL`，默认 `http://127.0.0.1:1234`；连接云端 HTTPS API 时配置 `TINY_LLM_ALLOW_HOSTS=api.openai.com` 与 `OPENAI_API_KEY`）
- `TINY_MODEL=route:<name>` 配合 `TINY_ROUTES` — 配置有序降级路由，内置候选冷却熔断、`Retry-After` 退避及思考块策略（`reasoningEffort`、`think`、`interleavedThinking`、`thinkTagMode`，详见 [ADR 0005](docs/decisions/0005-model-gateway.md)）
- `TINY_LLM_TTFT_MS` / `TINY_LLM_IDLE_MS` / `TINY_LLM_TIMEOUT_MS` — 分别控制首字超时（默认 `30000`）、流式字间空闲超时（`15000`）与总超时上限（`300000`）
- `TINY_MODEL=offline` — 无需真实 LLM，使用确定性离线决策脚本运行全套基础设施链路
- `TINY_LAB_REDIS=redis-server` — 通过 Unix Socket 挂载临时本地 Redis

### 2. 多进程集群模式（Docker Compose）

一键启动 PostgreSQL 17、SeaweedFS（S3）、Redis 7.4、无状态 Control 与 2 个并发 Worker 副本：

```sh
npm run cloud                 # 启动集群并映射到 127.0.0.1:4317
npm run cloud -- status       # 查看容器运行状态
npm run cloud -- redis-off    # 验证 Redis 宕机后的无损降级
npm run cloud -- redis-on     # 恢复 Redis 低延迟通道
npm run cloud -- down         # 停止集群（保留数据卷）
```

脱离 Compose 的独立多进程启动方式：

```sh
# 启动控制面
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... npm run control

# 启动 Worker 副本（支持 TINY_OBJECTS=oss 切换阿里云 OSS；TINY_WORKER_CONCURRENCY 默认为 4）
TINY_PG_URL=... TINY_S3_URL=... TINY_BUCKET=... TINY_S3_ID=... TINY_S3_SECRET=... TINY_WORKER_CONCURRENCY=8 npm run worker
```

### 3. 本地 CLI

```sh
npm run demo                                                  # 离线工具循环端到端自检
npm start -- run ./example "$MODEL" "Fix sum.js and verify"   # 对本地目录运行（终端交互审批）
npm start -- resume ./example "$RUN_ID"                       # 恢复被中断的任务
npm start -- trace ./example "$RUN_ID"                        # 打印脱敏后的元数据轨迹
```

---

## 验证与故障注入实验

```sh
npm run check                        # 类型检查、浏览器 JS 语法检查、160+ 测试与行为评测
npm run cloud:check                  # 完整 Docker Compose 集群验收（含节点故障转移与 Redis 断连）
npm run agent:check                  # 本地真实模型端到端验收（编辑、校验、撤销）
npm run experiment                   # 查看全部 20 项故障与不变式实验
npm run experiment -- zombie-worker  # 验证 epoch 栅栏拒绝僵尸 Worker 写入
npm run experiment -- handoff        # 验证跨 Worker 审批与断点接管
npm run experiment -- object-failure # 验证对象存储异常时的指针原子安全性
```

---

## 技术文档

- **架构与设计**：[技术方案](docs/technical-plan.md) · [分布式服务与接口规范](docs/cloud.md) · [外部存储集成（PG / Redis / S3 / OSS）](docs/cloud-integration.md) · [上下文工程](docs/context-engineering.md) · [运行透视与观测](docs/live-flow.md)
- **核心子系统**：[运行时循环与护栏](docs/runtime.md) · [沙箱后端（Seatbelt / Firecracker / NAS）](docs/sandbox-providers.md) · [计划与子 Agent 编排](docs/orchestration.md) · [长期记忆与混合检索](docs/long-memory.md) · [项目工作区](docs/project.md)
- **架构决策记录（ADR）**：[记忆模型](docs/decisions/0001-memory.md) · [沙箱安全](docs/decisions/0002-sandbox.md) · [会话工作区](docs/decisions/0003-session-workspace.md) · [沙箱生命周期](docs/decisions/0004-sandbox-lifecycle.md) · [模型网关](docs/decisions/0005-model-gateway.md)

---

## 安全与部署边界

- 定位为单租户 / 自托管运行时，未内置多租户账号与公网鉴权；请绑定回环地址或置于内网网关之后使用，切勿直接暴露到公网。
- 项目源码、`AGENTS.md`、`MEMORY.md`、技能文档与检索资料均严格作为不可信数据注入，无法授予工具权限或绕过人工审批。
- 工作区导入强制执行路径校验（拒绝隐藏路径、符号链接、硬链接、敏感凭据文件）与 UTF-8 配额上限（最多 200 个文件、单文件 256 KiB、总量 2 MiB）。

## 许可证

本项目由 [@iamroylim](https://github.com/iamroylim) 基于 [MIT 许可证](LICENSE) 开源。
