# 计划与子 Agent

父 Agent 负责计划、任务拆分和最终回答。`update_plan` 保存当前工作状态，`delegate_agents` 把独立问题交给有限并发的子 Agent，再按输入顺序返回结果。相互依赖的任务分成多次派发，父 Agent 可以把上游发现写入下一次的任务说明。这个实现对应 OpenAI Agents SDK 的 agents-as-tools 和 Anthropic 的 orchestrator-workers 工作流。只有需要独立证据或不同角度的任务才值得新增模型调用。 [OpenAI Agents SDK · Agent orchestration](https://openai.github.io/openai-agents-python/multi_agent/) · [Anthropic · Building effective AI agents](https://www.anthropic.com/research/building-effective-agents)

## 计划

`update_plan` 接收调用者最后见过的版本和完整清单。

```json
{
  "revision": 0,
  "items": [
    { "id": "baseline", "title": "记录当前行为", "status": "in_progress" },
    { "id": "review", "title": "汇总回归检查", "status": "pending" }
  ]
}
```

- 每轮从版本 `0` 和空清单开始，清单最多 12 项。同一时间最多一项 `in_progress`。这项限制适用于父计划，多个子 Agent 可以同时为该项收集证据。
- 可以插入、重排、修改或移除 `pending` 项，也可以直接记录已完成或已跳过的工作。`in_progress` 只能转到 `completed` 或 `skipped`。已经开始的项保留 ID 和标题，终态不可撤回。
- 成功回执为 `{revision,items}`。相同计划保留原版本。过期版本或非法迁移会返回 `{error,plan}`，供父 Agent 基于当前清单重新提交。已有 `callId` 且参数一致时直接返回原回执。
- 每轮计划从完整检查点的成功回执恢复。`currentTeamPlan(run.turns)` 可向父模型提供当前清单，即使旧工具消息已经压缩。暂停、进程退出和租约接管都沿用父运行的检查点。

结构化清单和持久化机制分别对应 LangChain 的 `write_todos` 与 LangGraph 的运行检查点。本文的版本校验、状态规则和数量上限是 Tiny Agent 的实现选择。 [LangChain Deep Agents · Task planning](https://docs.langchain.com/oss/javascript/deepagents/overview#task-planning) · [LangGraph · Persistence](https://docs.langchain.com/oss/javascript/langgraph/persistence)

## 派发

```json
{
  "concurrency": 2,
  "tasks": [
    { "id": "read", "task": "读取 sum.js 并指出实现与求和预期的差异", "tools": ["read_file"] },
    { "id": "examples", "task": "用 check_js 检查两个正负数边界案例", "tools": ["check_js"], "maxSteps": 4 }
  ]
}
```

- 每批最多 4 项，默认同时运行 2 项，可设为 1。每个子 Agent 启动独立 `runLoop`，默认 4 个决策步，范围为 1 至 6 步。子任务超时默认 20 秒，范围为 100 毫秒至 60 秒，从子任务获得并发位置起算。整批限时 60 秒，排队时间计入整批限时。
- 普通模式通过项目 `gateway` 调用父任务已选定的模型或已冻结的路由。子任务参数没有模型字段。一次路由决策沿用网关的最多两次请求策略。已有用量字段会进入生成跨度。步数限制独立于供应商 Token 用量，当前接口未提供硬性 Token 或金额配额。
- 子 Agent 收到单独的系统提示、显式任务说明和自己的工具历史。父对话、计划、记忆和兄弟任务结果不会自动传入。子工具权限取父任务启用清单、可选的子任务清单及 `list_files`、`read_file`、`load_skill`、`check_js` 的交集。模型可见工具与执行权限均受此交集约束。文件操作局限于子任务专有临时目录中的 `sum.js` 快照。`check_js` 使用项目现有 MCP 和 QuickJS。 [Claude Code · Custom subagents](https://code.claude.com/docs/en/sub-agents)
- 工具回执为 `{children:[{id,status,answer,steps,mode}]}`。至少一个子任务返回完整答复时，批次状态为 `ok`。父 Agent 应逐项读取 `completed`、`failed`、`timed_out`、`budget`、`repeat` 和 `stalled`。`completed` 表示子循环已结束并返回答案，检查表达式仍可能为 `false`。父取消会中断正在运行的调用，停止排队并返回 `interrupted`，此次结果不附带可提交跨度。每项答案最多 1500 个 UTF-16 代码单元。
- 子任务是一次派发内的临时执行，模型请求与工作副本不会独立进检查点。父运行若在工具完成提交前失去执行权，接管者可重跑该批只读任务。重跑仍会产生模型请求和费用。

## Worker 接口和 Trace

工具目录可从 `src/core/orchestration/schema.ts` 导入 `teamTools`，主入口 `src/core/orchestration/index.ts` 也导出它。默认是否启用由 Worker 的运行配置决定。`runTeamTool` 接受 `call`、`callId`、完整 `turns`、`source`、`model`、可选 `route`、`enabledTools`、可选 `signal`、`db`、`runId`、`epoch` 和 `step`。它不会自行写入 PostgreSQL。

```ts
const { teamSpans, ...result } = await runTeamTool(input)
```

`result` 按普通 `Result` 交给运行循环。`teamSpans?: TeamSpan[]` 的元素与 `span(tx, traceId, observation)` 的第三个参数相同，包含 ID、父跨度、类别、状态、起止耗时和结构化输入输出。父工具跨度 ID 为 `a${epoch}/t${step}`，每个子 Agent 在其下拥有独立的 `agent` 跨度，各模型决策和工具执行又挂在该子 Agent 下。子跨度记录工具名、步数、状态、路由和已知用量，不重复记录源码、完整任务文本或子答复。 [OpenAI Agents SDK · Tracing](https://openai.github.io/openai-agents-python/tracing/)

将拆出的 `teamSpans` 绑定到原 `callId`，在工具完成的检查点发布事务中确认 `signal`、运行 ID、epoch 和当前调用身份后，用现有 `span(tx, runId, observation)` 写入。该事务应以 `owned` 获取父运行行锁，并将父工具跨度、子跨度和检查点指针一起提交。父工具常规记录路径需避免重复插入该跨度。检查点或必要事件写入失败会回滚事务，接管者可以从上一检查点重放。可选观测发生数据错误时回滚到保存点，标记观测缺失，工具结果仍可发布。对已提交回执的重复调用只返回原结果。`renderTeam(container, turns)` 接受完整工具回合，展示最新计划与派发回执。

## 离线演示

运行 `node --test test/orchestration.test.ts`。离线测试使用 `model: 'offline'`，每项显式提供 `offlineCheck` 表达式并启用 `check_js`。确定性脚本经过同一个子 `runLoop`，执行实际 QuickJS 检查并返回观察值，结果与 Trace 均标记为离线检查。测试输入为 `a - b` 时，`sum(2, 3) === 5` 实际返回 `false`，`sum(-2, 3)` 实际返回 `-5`。模型协议测试用本机临时 HTTP 端点模拟响应，覆盖实际网关、路由回退、上下文隔离、权限校验、并发、预算、超时与取消。
