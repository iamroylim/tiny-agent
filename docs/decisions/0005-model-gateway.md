# ADR 0005 · 一个决策步可以请求几次模型

[技术方案](../technical-plan.md) · [交互演示](../../web/execution.html) · [Runtime](../runtime.md) · [沙箱生命周期](0004-sandbox-lifecycle.md)

**决定**　保留进程内网关。默认 `offline` 零网络，直接指定本机模型时只尝试一次。显式选择命名路由才会按能力筛选模型，并且最多切换一次。没有连接 OpenRouter 或其他付费服务。

## 1　先看一次真实的路由实验

运行 `npm run experiment -- routing`。实验用临时 PGlite 和回环 HTTP 测试服务，不需要模型或密钥。

```text
第 1 步，Runtime 先保存 steps=1
  └─ Worker 读取已冻结的 route:code
       ├─ text             tools=false     跳过，未发请求
       ├─ primary          Ollama          第 1 次尝试 → HTTP 503
       └─ openai:backup    兼容端点         第 2 次尝试 → HTTP 200
          └─ 返回一个决策 → Runtime 继续，只有 1 条 dispatch
```

这里涉及三种不同的计数。Worker 认领次数用 `epoch`，模型决策步用 `step`，网关在同一步向几个目标发过请求用 `attempt`。切换模型不会续租、增加审批权、清空历史或重置死循环保护。

**为什么在请求之前就登记？** 假设在 HTTP 发出后进程消失。接管者知道这个步骤已经占过预算，却无法确认远端有没有生成答案。以 `started` 保留未知比把它算成零次调用更可靠。若没有 pending，现有 Runtime 会在下一步重新决策。已经保存 pending 就处理原提案，不再询问模型。

## 模型的窗口与备用路径

可以给 `TINY_ROUTES` 的每个候选增加 `contextWindow`、`maxOutputTokens` 和 `tokenizer`。例如以下配置让第二个候选在 8K 窗口下重新组装，工具定义也计入输入。

```json
{"code":[{"model":"openai:first","tools":true,"contextWindow":128000},{"model":"second","tools":true,"contextWindow":8192,"maxOutputTokens":1024,"tokenizer":"cl100k_base"}]}
```

首个候选返回 503 后，第二个候选按自己的协议重新计数。窗口取运行配置和模型上限的较小值，若缩小则同步压低输出、余量、近期原文与摘要目标。预算放不下强制保留的输入时直接失败。配置由部署方按实际模型填写，示例中的名字和分词器只用于模拟。查看[预算与摘要](../context-engineering.md)了解额外的无工具摘要请求。网关的两次尝试上限针对主决策，模型摘要单独计量。

## 2　参考 OpenRouter 的哪些机制

| 公开机制 | Tiny 的实现和取舍 |
| --- | --- |
| [Provider Routing](https://openrouter.ai/docs/guides/routing/provider-selection) 包含排序、候选约束和参数支持检查 | 用部署方给出的有序名单同时限定可选目标。模型名映射到本机 Ollama 或 OpenAI 兼容协议。Agent 强制要求声明支持 tools，评测走纯文本 |
| [Model Fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks) 可以按顺序尝试其他模型 | 只在显式 HTTP 429 或 503 时尝试一次备选。认证失败、内容过滤和格式错误都停止 |
| [流式错误](https://openrouter.ai/docs/api_reference/streaming) 可能在成功响应开始后出现 | 收到 HTTP 200 后，即使尚未显示文字也不换目标。Ollama 必须读到合法结束帧。OpenAI 兼容对话用 SSE，要求收到 `[DONE]`。上游直接返回 JSON 时解析同一次响应 |
| [用量统计](https://openrouter.ai/docs/cookbook/administration/usage-accounting) 区分不同 Token 与费用 | 记录端点实际报告的输入、输出、缓存命中（`cached_tokens` / `cache_read_input_tokens`）及思考（`reasoning_tokens`）Token。缺失记 null，不估算账单，也不把一次逻辑决策当成只付一次费 |

OpenRouter 可以分别选择模型及承载同一模型的供应商。Tiny 的候选只标识「协议 + 模型名」。同一模型在两个协议端点出现时，是否真的提供相同权重和能力，由部署者负责验证。`openai:` 在此表示 OpenAI 兼容协议；默认仅允许回环地址，显式配置 `TINY_LLM_ALLOW_HOSTS`（HTTPS 域名白名单，并在建立 TCP 连接时校验证书与解析 IP 禁止私网/元数据地址）与 `OPENAI_API_KEY` 后可连接云端 HTTPS 服务。

## 3　如何运行

**直接运行实验**不需要设置任何环境变量。若本机已部署了两个模型，可将下列示例名称换成对应的真实模型 ID。以 Lab 为例。

```sh
TINY_MODEL=route:code \
TINY_ROUTES='{"code":[{"model":"local-a","tools":true},{"model":"openai:local-b","tools":true}]}' \
npm run lab
```

- 在 Control 进程配置路由。模型名不含 URL、密钥或请求头。`OLLAMA_BASE_URL` 默认使用本机 11434，`OPENAI_BASE_URL` 默认使用本机 1234。默认拒绝未列入 `TINY_LLM_ALLOW_HOSTS` 的远程地址，并始终拒绝非 HTTPS 远程地址、私网/元数据 IP、URL 凭据和 HTTP 跳转。回环服务自身的转发行为仍由部署者负责。
- 一条路由声明 1 到 4 个不同候选。禁止嵌套路由和离线脚本混用。只读模型可以声明 `tools:false` 用于 Tiny Promptfoo。能力由配置声明，不做自动探测。Agent 仍会用协议校验拒绝格式错误或多工具响应。
- [收件](../../src/infra/db.ts)先认幂等键。新 Run 将候选列表复制到 `context.route`，同一 Run 换 Worker 后沿用原顺序。移除别名也不影响已接收请求按键重试。冻结范围不含模型权重与实际端口，执行时照常检查本机地址。若某个目标必须立即停用，应同时取消有关活动任务。
- 无合法配置或没有支持工具的候选，Agent 收件返回 503，避免排队和扣步。`GET /health` 的 `agentReady` 只检查路由配置，不向模型发探测请求。运行时若冻结配置损坏，网关抛出 `NoRoute`，禁止退到普通文本回答。

## 4　失败时能不能继续

| 首选目标的结果 | 尝试备选 | 原因 |
| --- | --- | --- |
| 429、503，尚有候选且本步未取消 | 是 | 明确的忙碌或不可用响应，尚无可消费的模型内容 |
| 400、401、403、500、重定向 | 否 | 参数、授权、服务内部问题都需要显式暴露 |
| 断网、超时、Worker 停机、失租、用户取消 | 否 | 无法判定远端进度，或执行权已经变化 |
| 200 后连接中断、无结束帧、参数 JSON 损坏、多个工具 | 否 | 不拼接两个答案，不执行半条工具指令 |
| 合法编辑提案 | 否 | 转交 Runtime 保存 pending，再由程序检查权限和审批 |
| 备选仍繁忙 | 否 | 上限两次。停止任务，保留尝试记录 |

[路由器](../../src/llm/router.ts)过滤后经 `RouteBreaker` 跳过冷却中的候选（尊重 `Retry-After` 头与连续繁忙退避，全员冷却时快速失败不继续轰炸上游），每步最多发起两次真实 HTTP 尝试；超时拆分为首字超时（`TINY_LLM_TTFT_MS`，默认 30s）、流式字间空闲超时（`TINY_LLM_IDLE_MS`，默认 15s）与整步总截止时间（`TINY_LLM_TIMEOUT_MS`，默认 300s）。调用前后经 [Worker](../../src/worker/runner.ts) 在短事务内验证租约、登记或更新 `tiny_dispatches.routes`，HTTP 不在事务内等待。主任务默认最多 12 步，对应命名路由最多派发 24 次模型请求。把[决策上限](../runtime.md#settings)调整为 N，主任务最多派发 2N 次。独立脚本复核和 Promptfoo 批次有自己的限制。这个上限不包含下游代理内部可能发生的转发。

## 思考块（Thinking / Reasoning Block）与交错思考纪律

推理模型（如 DeepSeek-R1/V3.2、Qwen3、o3 等）在流式与上下文编排上采用严格隔离的五层闭环：

1. **规范化数据模型**：思考内容以结构化 `ReasoningBlock`（`{ text, provider, model, signature?, redacted? }`）存于 OSS 检查点的 `Turn` 与 `Run.end`；绝不混入 `tiny_runs.answer`、`tiny_events` 或 `progress()` 停滞证据。
2. **原生解析与 `<think>` 状态机**：优先读取 OpenAI `delta.reasoning_content` / `reasoning` 与 Ollama `message.thinking`；无原生思考字段且正文开头出现 `<think>` 时（可通过候选 `thinkTagMode: 'off'` 关闭），通过流式状态机剥离 `<think>...</think>`，不误伤正文或代码中的 `<think>` 字面量，未闭合块按不完整报错。
3. **双通道实时流**：Redis 独立频道（`tiny:thinking` / `tiny:delta`）与 SSE（`event: thinking` / `event: delta`）分通道缓存、背压追赶，并在暂停/取消时跨进程失效旧租约预览，前端在回答上方独立折叠展示思考过程。
4. **跨轮剥离与同模型交错回传**：跨用户轮次（`history[]`）永久剥离思考块以保住 KV Cache 前缀稳定；同轮多步工具链默认不回传，仅在路由候选显式配置 `interleavedThinking: true` 且 `(provider, model)` 与当前目标完全一致时回传，跨模型降级自动剥离异构思考与签名，并在预算紧张时优先于工具回执裁剪旧步思考。
5. **预算与计量**：路由候选可按需声明 `reasoningEffort`（OpenAI）或 `think`（Ollama）；对配置 `reasoningEffort` 或 o 系列 / GPT-5 等推理模型自动发送 `max_completion_tokens`，其余兼容端点沿用 `max_tokens`。思考与正文共享 `outputReserve`（`max_tokens` / `max_completion_tokens` / `num_predict`），部署方需为开启思考的候选留足输出上限。上游返回的 `completion_tokens_details.reasoning_tokens` 持久化至 `tiny_dispatches.reasoning_tokens`。

## 5　怎样从 Trace 查出故障

```sql
SELECT step, outcome, input_tokens, output_tokens, cached_tokens, reasoning_tokens, routes
FROM tiny_dispatches
WHERE run_id = $1 ORDER BY step;
```

- **一次决策看一个 generation。** 名称显示最后尝试的模型，输出中的 `routes` 列出顺序、协议、HTTP 状态、结果和耗时。直接指定单模型或离线脚本时列表为空。失败或重启可能只留下数据库的派发记录。`started` 不能证明对方已收到请求。
- **看用量时注意缺失。** 实验中第二个服务只报告输入 12。输出和该步总量均未知，不能说「一共花了 12」。列表汇总的是有完整计数的步骤。失败的前一次请求可能缺少用量。
- **看即时文字时核对四个编号。** SSE 按任务订阅，增量携带 `epoch, step, attempt`。页面换步清空上一段，丢弃旧编号，等待或结束时隐藏临时内容。重连后若缓存仍在，先用 `replace: true` 替换已生成的整段，再追加新的文字。持久事件通过 `Last-Event-ID` 补齐，最终答复读取已提交记录。
- **评测矩阵要稳定。** A、B 两个提示选择同一条 `route:test`，A 由主模型回答，B 切到备用模型。表里始终是一行两格，点击各自的 Trace 才能看到实际模型和尝试。比较具体模型能力时应固定单一模型，避免混入路由效果。

**以后再加什么？** 需要跨进程统一配额治理或任意多租户外部供应商时再拆出独立网关，补齐 TPM 令牌桶、费用上限与按模型/端点拆分的时延与错误率选路。当前冷却熔断为进程内状态，没有跨 Worker 共享配额或生产计费。
