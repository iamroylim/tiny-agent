# 6. 恢复、观测和评测

一次任务可能在 Worker 忙的时候排队，也可能在写文件前等待你的批准。此时把全部状态存在某一个进程里会很脆弱。Tiny Agent 用数据库记录谁能执行、任务当前在哪，另外保存能恢复的不可变检查点。整套系统通过 [start.ts](../../src/entrypoints/start.ts)（`dev | api | worker`）仅支持两套环境：本地 `dev`（内嵌 PGlite + 本地对象目录）和 `prod`/`docker`（PostgreSQL + S3/OSS + Redis）。

## 数据分别放在哪里

| 组件 | 在这套系统里负责什么 | 源码 |
| --- | --- | --- |
| Console 与 API Server | 收任务和审批、读取状态、通过 SSE 通知页面（`createApiServer`） | [server.ts](../../src/api/server.ts) |
| Worker | 认领任务、恢复检查点、运行循环、执行独立验证和提交结果（`startWorker`） | [worker.ts](../../src/worker/worker.ts) |
| PostgreSQL 或本地 `dev` 的 PGlite | 18 张核心表：任务（`runs`）、会话（`sessions`）、租约（`run_leases`、`lease_version`、`lease_expires_at`）、事件、配置、子任务（`child_runs`）与 `checkpoint_path` 指针 | [schema.sql](../../src/infra/schema.sql)、[db.ts](../../src/infra/db.ts)、[bootstrap.ts](../../src/infra/bootstrap.ts) |
| 本地对象目录、S3 或 OSS | 保存不可变的 `Checkpoint = { loopState, files }`（`checkpoints/`）及超过 32 KiB 的单步模型输入（`model-inputs/`） | [object-store.ts](../../src/infra/object-store.ts)、[checkpoints.ts](../../src/infra/checkpoints.ts)、[oss.ts](../../src/infra/oss.ts) |
| Redis（`prod`/`docker` 或配置 `TINY_DEV_REDIS` 时） | 唤醒 Worker、推动事件刷新及转发文本/思考增量。缺失时由数据库扫描承担恢复必需的调度 | [event-bus.ts](../../src/infra/event-bus.ts) |

从 `#flow` 打开一条已完成 Run，按记录核对提交、模型决策、工具、独立验证和保存的先后关系。模型返回文字增量说明响应正在发生。最终状态与 `checkpoint_path` 指针才决定这次结果是否已经提交。

## 刷新页面会不会让模型重来

让本机模型写一段较长的回答，看到文字出现后刷新页面。只要 API Server 内存里还有这段流式前缀，就会先把已经写出的部分发回来，再逐段追加。最终答案以任务保存的版本为准。页面断开不会让模型重来。

再点一次「停止生成」，观察状态变成「已打断」。点「继续执行」时，Worker 从检查点重新接手。没有提交完的回答可能重新生成，措辞也可能变化。两次操作的区别是前者只改变了查看连接，后者改变了任务状态。

## 旧 Worker 实际还活着怎么办

租约可理解成一段时间内的执行资格（`lease_expires_at`），每次新认领还会换一个递增版本号，代码称为 `lease_version`（`leaseVersion`）。`commitCheckpoint()` 切换指针前，由 `withLease()` 在短事务里同时校验任务状态、租约未过期和当前 `lease_version`。早先 Worker 即使恢复运行并已上传对象，旧版本号也无法发布新指针。新 Worker 从数据库指向的上一个已提交 `checkpoint_path` 继续。Run 中断期间确实没有完成提交的动作，要按受控环境的可重放规则处理。

去 [整体技术方案](../technical-plan.md) 找「哪一步算生效」，再运行仓库自带的本地实验或完整 Docker 集群验收，观察两个 Worker 依次竞争的证据。

```sh
npm run experiment -- zombie-worker
npm run docker:check
```

不同工具的副作用决定能不能重放。这个练习中的受控工作副本可以按检查点重建。若未来新增外部发信等不可重来动作，就需要明确幂等和失败恢复契约。

## Trace 和评测怎么配合

- `#traces` 是单次运行的执行证据。Trace 可以列出父子跨度（含 `delegate_agents` 子任务与 `review` 独立复核）、用量、耗时、调用结果和状态。先定位具体失败的步骤，再回工作区和上下文确认输入与结果。
- `#eval` 用一组固定输入和断言比较提示或提供商（[eval-suite.ts](../../src/observability/eval-suite.ts)、[evals.ts](../../src/observability/evals.ts)）。给正确结果写能失败的断言，例如「既加上正数，又覆盖异号抵消」。`mock:echo` / `mock:upper` 基线适合检验断言是否接通，真实质量要用代表实际问题的任务来测。
- 多文件真实编码评测（[agent-eval.ts](../../src/observability/agent-eval.ts)）覆盖跨文件 TypeScript 修复、验证失败后的自主纠错与虚假完成拦截，评测端独立持有不可变测试基线（`gradeFiles`）以防模型改弱测试，输出 `pass@1`、`pass@k`、`passAllK`、自纠率与耗时分位数。可分别运行 `npm run check`、`npm run eval`、`npm run promptfoo` 或 `TINY_MODEL=qwen3:4b-instruct npm run eval:agent` 观察结果。

**面试示范**

> Worker 可接管的前提是 `Checkpoint = { loopState, files }` 可持久化。对象写入后，由当前租约拥有者通过 `withLease()` 与 `commitCheckpoint()` 在数据库事务中原子切换 `checkpoint_path`，旧 `lease_version` 的 Worker 无法提交。诊断单次失败时我查 Trace、调试帧和检查点，判断系统性退化时我用可重复的断言矩阵和不可变基线的编码评测集（`eval:agent`）。

回到 [课程入口](README.md)，或者继续读 [云端架构](../cloud.md) 与 [云端集成实验](../cloud-integration.md)。
