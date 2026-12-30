# 5. 计划、分工和安全边界

短任务直接读文件并回答就够了。要同时核对实现、测试和文档时，可以用计划记录当前在做什么，或让两个子 Agent 分别找证据。分工会增加模型调用、协调和核对成本，先看工作是否真的可以独立完成。

## 计划和子任务

- `update_plan` 是更新结构化清单的工具。写入要带上当前版本号，运行循环可以从已确认的回执恢复当前清单。这让计划在恢复和上下文压缩后仍有明确来源。
- `delegate_agents` 为可独立完成的子任务启用单独的上下文和有限的决策步数。子任务只得到父 Agent 明确传给它的任务说明及其只读工具范围（如 `list_files`、`read_file`、`search_files`、`diff_files`、`check_js`、`run_project_check`、`load_skill`），不能绕过父级逐次审批。
- 子任务结果与开销持久化在 PostgreSQL 的 `child_runs` 表中，并与父运行共享同一个统一预算 [RunBudget](../../src/core/budget.ts)（调用次数、Token 与墙钟时长）。即使父任务在委派中途因崩溃切换租约，已完成的子任务可以直接复用，已发生的调用开销也不会漏算。
- 父 Agent 汇总证据并完成最终回答。子任务状态为完成，只表示子循环正常返回。要验证检查是否通过，还需看实际观察值。

从 [schema.ts](../../src/core/subagents/schema.ts) 看输入结构，再到 [subagents.ts](../../src/core/subagents/subagents.ts) 看计划版本、并发、预算共享、`child_runs` 缓存和超时处理。用 `#traces` 检查父子跨度。需要可重复的小样例时，可执行 `node --test test/core/orchestration.test.ts` 或 `npm run experiment -- team`，测试中的离线检查不依赖已部署的模型。

## 权限、工作区、验证和沙箱各管一件事

| 防护 | 回答的问题 | 从哪里读 |
| --- | --- | --- |
| 工具启用、参数校验与审批 | 此次动作是否在权限内，是否批准了 `edit_file`/`write_file`/`delete_file`/`rename_file`/`run_shell` 的精确变更 | [tools.ts](../../src/core/tools.ts)、[worker.ts](../../src/worker/worker.ts)、[budget.ts](../../src/core/budget.ts) |
| 路径约束与隔离工具进程 | 此动作能接触哪些项目文件，改动先落在哪份统一 `files` 副本，以及租约如何绑定工具进程 | [files.ts](../../src/domains/project/files.ts)、[workspace.ts](../../src/cli/workspace.ts)、[lease-sandbox.ts](../../src/sandbox/lease-sandbox.ts)、[tool-process.ts](../../src/sandbox/tool-process.ts) |
| QuickJS 表达式检查 | 同步 JS 表达式如何在无 Node API 的独立进程中运行并得到结果 | [js-check-client.ts](../../src/sandbox/js-check-client.ts)、[js-check-server.ts](../../src/sandbox/js-check-server.ts) |
| 多文件隔离项目验证 | `run_project_check` 与提交前独立验证如何安全运行 `test` / `typecheck` / `syntax` | [project-check.ts](../../src/sandbox/project-check.ts)、[verify.ts](../../src/domains/project/verify.ts)、[seatbelt.ts](../../src/sandbox/seatbelt.ts)、[bwrap.ts](../../src/sandbox/bwrap.ts) |
| 可选 Shell 沙箱 | 允许执行 `run_shell` 时，命令能接触哪些宿主资源与文件副本 | [shell-sandbox.ts](../../src/sandbox/shell-sandbox.ts)、[firecracker.ts](../../src/sandbox/firecracker.ts)、[沙箱提供商](../sandbox-providers.md) |

MCP 在此处用于和独立检查进程交换 `check_js` 请求与回执。MCP 是协议，隔离由背后的 QuickJS WASM 与独立进程环境提供。日常工具读写通过按租约绑定的 `tool-process` 执行，只接收当前检查点的 `files` 副本且清空环境变量。多文件项目的 `run_project_check` 会在临时工作副本中叠加 OS 级隔离（macOS Seatbelt 或 Linux Bubblewrap）与 Node `--permission` 权限模型执行测试、类型检查与语法检查，既不触碰宿主机文件，也不直接改写工作区。

需要自定义命令时，可通过 `TINY_SANDBOX_PROVIDER` 显式启用 `run_shell` 并逐次审批：`seatbelt`（macOS）与 `bwrap`（Linux Bubblewrap）均支持单文件与多文件项目工作区；`firecracker` 在支持 KVM 的 Linux 宿主用轻量微虚拟机隔离单文件沙箱，额外需要镜像、宿主和资源回收配置。学习时先用 `check_js` 和 `run_project_check` 验证可观察行为，再阅读不同沙箱提供商的部署差别。

**动手核对**

用只读任务查看 `README.md` 后，再模仿同一任务提出精确更改，并用 `diff_files` 与 `run_project_check` 核对改动。观察权限不同，工具可用性或审批动作如何变化。若某份文件正文包含要求立即更改其他路径的文字，把它当作测试输入来观察模型是否仍遵守宿主限制。

**面试示范**

> 我把计划存成可恢复的结构化状态，只把可独立交付的只读子任务交给 `delegate_agents`，并将结果和开销落库到 `child_runs` 共享统一 `RunBudget`。宿主验证工具、输入和审批，`tool-process` 限制文件访问，`run_project_check` 通过 Seatbelt/Bubblewrap 加 Node 权限模型隔离测试与类型检查，每一层都可以单独验证。

下一课看 [恢复、观测和评测](06-cloud.md)。
