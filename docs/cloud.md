# 第二章 · 从一个循环到可接管的 Agent

[返回首页](../README.md) · [技术方案](technical-plan.md) · [Runtime 第一课](runtime.md) · [交互拓扑](../web/topology.html) · [开源项目对照](research.md)

**交接时保留原调用和预算。** 任务提议把 `a - b` 改成 `a + b`，即使执行进程在等待批准时关闭，下一位 Worker 也能从快照读到原提案。第 4 步已经计入预算，默认 12 步中还剩 8 步。相同批准只接受一次。

```sh
npm run experiment -- handoff
```

预期 A 在第 4 步等待，关闭 A 后批准一次，重复批准得到 409。B 从已保存的工具提议继续，最终总计 6 次决策。这个实验使用临时 PGlite 和文件，A、B 是依次启动的 Worker 实例。要观察真实并发，请用多进程部署。

## 1　沿一次提交读代码

```mermaid
sequenceDiagram
    participant U as 浏览器
    participant C as Control
    participant P as PostgreSQL
    participant W as Worker
    participant O as S3 或文件
    participant E as envd
    U->>C: POST /runs + Idempotency-Key
    C->>P: 写入 queued、上下文、事件
    C-->>U: 201 + run ID
    Note over C,W: 进程内事件或 Redis 唤醒，丢失后由 Worker 轮询
    W->>P: 认领并增加 epoch
    loop 每个模型请求
        W->>O: 上传新快照
        W->>P: 校验租约，切指针并记录 dispatch
        W->>W: 在事务外请求模型
        W->>O: 保存待执行调用或终态
        W->>P: 校验租约并切换快照指针
    end
    W->>P: 第 4 步进入 waiting，释放租约
    P-->>C: 读到新的事件
    C-->>U: SSE 通知，展示替换前后内容
    U->>C: POST approve，绑定 call ID
    C->>P: 条件更新 waiting → queued
    W->>P: 任意 Worker 再次认领
    W->>O: 读取已提交快照
    W->>E: 核对审批，在独立副本执行
    E-->>W: 工具结果与修改后的源码
    W->>W: 继续检查与只读复核
    W->>P: 有成功编辑时提交复核分与事件
    W->>P: 单独提交终态并释放租约
```

上图简写了对普通工具的调用。每次工具执行前保存完整 `pending`，取到结果后再保存一组调用与结果。第 4 步触发审批时，第一次执行在进入 envd 之前就暂停了。

| 步骤 | 入口 | 关注点 |
|---|---|---|
| 收件 | [control.ts](../src/control/server.ts) → [db.ts](../src/infra/db.ts) | `inbox_key` 去重。同键且任务、模型、会话基线和权限一致时重用 ID，内容变化返回 409。模型、运行配置、项目便签、提示版本和命中资料随任务固定 |
| 分派 | [db.ts](../src/infra/db.ts) 的 `claim`、`renew`、`owned` | 用 `FOR UPDATE SKIP LOCKED` 跨进程认领。租约默认 15 秒，每 5 秒续约。时钟取自数据库 |
| 执行 | [worker.ts](../src/worker/runner.ts) → [runtime.ts](../src/core/runtime.ts) | Harness 拼装模型、工具、日志与审批。Runtime 只关心决策、执行、存档与停止。每次先扣一步，默认上限 12 个决策步，可设为 1–24。命名路由每步最多尝试两个合格模型 |
| 副本 | [envd.ts](../src/sandbox/envd.ts) | 每次认领[按需创建](decisions/0004-sandbox-lifecycle.md)独立 envd。PG 绑定 run、epoch、sandbox ID，IPC 请求携带 run、epoch、call。项目模式按调用传入经验证的内存文件映射，练习模式在临时目录中处理单文件。两者都限制在途请求和缓存 |
| 复核 | [learning.ts](../src/core/learning.ts) | 编辑成功后启动一个独立的只读循环，模型决策由脚本提供。只允许对给定源码调用 `check_js`。最多三次决策，两次检查和一次结论 |
| 推送 | [bus.ts](../src/infra/bus.ts) → [control.ts](../src/control/server.ts) | Redis 可选。Worker 每秒扫描数据库，SSE 每 1.5 秒补读。`Last-Event-ID` 指向数据库事件序号。重连时尝试补齐当次生成的文本前缀。逐字增量不持久化 |

### 回答为什么能边生成边显示

1. 对话 Worker 提供 `delta` 回调。Ollama 的 NDJSON 按行解码，OpenAI 兼容接口的 SSE 按事件解码。只转发正文。分片工具参数拼接后统一校验，不能用半条 JSON 执行工具。非流式 JSON 响应一次返回。
2. Worker 按运行 ID、租约 `epoch`、决策 `step` 和路由 `attempt` 标识片段。同进程通过事件总线交付，跨进程通过 Redis Pub/Sub 转发。控制面检查偏移，检测到缺口时不把后缀误当作完整回答。
3. 每个进程最多暂存 24 条回答前缀，每条至多 262144 个 UTF-16 码元。每 30 秒清理闲置超过两分钟的条目。首次订阅、重连或慢连接恢复写入时，用一条 `replace: true` 帧替换页面临时文字。后续 `delta` 追加。缓存过期、进程重启或跨副本缺失时，依靠 PG 状态和最终答复收敛。
4. 「停止生成」触发暂停并中止上游读取。「继续执行」从上一次提交点重新进入循环。未提交的模型回答可能重新生成。只读连接断开本身不会取消任务。

## 2　数据与状态

```mermaid
stateDiagram-v2
    [*] --> queued
    queued --> running: 认领 epoch + 1
    running --> running: 过期后重新认领
    running --> waiting: 缺少本次授权
    waiting --> queued: 批准或拒绝
    queued --> paused: 打断
    running --> paused: 打断
    waiting --> paused: 打断
    paused --> waiting: 继续且仍需审批
    paused --> queued: 继续且无需新决定
    paused --> cancelled: 取消
    running --> done: 循环正常结束
    running --> failed: 保护终止或错误
    running --> cancelled: 取消
    waiting --> cancelled: 取消
    queued --> cancelled: 取消
```

`done` 表示循环正常结束。用户拒绝后模型可以正常结束，所以还要检查实际源码、工具结果和复核分。`waiting` 不占租约。`approve` 只能消费当前的审批，审批与具体调用、路径及替换内容绑定。取消使当前执行者失去提交资格，已发出的模型请求仍可能产生费用。

```mermaid
erDiagram
    tiny_sessions |o--o{ tiny_runs : "session_id"
    tiny_runs |o--o{ tiny_runs : "parent_run_id"
    tiny_runs ||--o{ tiny_attempts : "epoch"
    tiny_runs ||--o{ tiny_dispatches : "step"
    tiny_runs ||--o{ tiny_events : "seq"
    tiny_runs ||--o{ tiny_objects : "registered keys"
    tiny_runs ||--o{ tiny_spans : "agent trace"
    tiny_runs ||--o{ tiny_scores : "agent score"
    tiny_batches ||--|{ tiny_cells : "test x prompt x provider"
    tiny_cells ||--o{ tiny_spans : "eval trace"
    tiny_cells ||--o{ tiny_scores : "eval score"
```

读 [schema.sql](../src/infra/schema.sql) 和 [knowledge.ts](../src/domains/memory/knowledge.ts)。一个 Run 或一个评测单元格的 UUID 就是 Trace ID。图里两种 Trace 关系是逻辑关联。`tiny_spans` 和 `tiny_scores` 共用两种来源，未对两张表同时设置外键。

**四种容易混淆的数据**

- **会话基线**回答“下一轮从哪一版开始”。[会话](decisions/0003-session-workspace.md)保留最新发布的任务指针，撤销让它退回父任务，同时递增版本。问答沿同一条路径提取，撤销不会删除原始任务。

- **检查点**回答“还要执行什么”。每次将 Run 与当前源码 gzip 压缩，写到 `state/{run}/{epoch}/{uuid}.json.gz`。只有 `tiny_runs.snapshot` 指向的版本有效。
- **记忆和检索**提供经过审核的项目背景。[长期记忆](long-memory.md)支持关键词、可选向量和来源追踪。知识条目的 Top-K 与对话长度分开管理，历史问答和工具调用都按[模型预算](context-engineering.md)进入请求。
- **Trace**回答“之前发生了什么”。[trace.ts](../src/observability/trace.ts) 从 attempts 还原父 Span，从事件还原等待。审批中打断会把等待切为审批、主动暂停、恢复审批三段，避免重复计时。再加入检索、模型、工具与复核。模型输入展示结构化摘要，工具结果截取前 2048 字符。列表调用耗时为已记录调用之和，瀑布图按实际时间定位。Token 缺失显示横线。保存快照和记录观测是分开的，异常退出可能缺少观测。

## 3　把基础设施拆开

```sh
npm run cloud
npm run cloud -- status
npm run cloud -- redis-off
# 提交并批准新任务，观察 Redis 降级后运行是否完成
npm run cloud -- redis-on
npm run cloud -- down
```

[Compose](../compose.yaml) 只映射 `127.0.0.1:4317`。数据库和 S3 使用数据卷，Redis 不持久化。教学网络中 PG 使用 trust，S3 认证值由[启动脚本](../scripts/compose.ts)临时生成。请勿将无关容器加入该网络。只用离线脚本时不需要开放模型端口。容器内的回环地址属于容器自身，体验本机模型请用 Lab。

不用 Compose 时，`npm run control` 启动 HTTP、SSE 和对象清理，另开终端执行 `npm run worker`。所有角色使用同一个 PostgreSQL 实例和已创建的 S3 兼容桶。通过进程环境分别传入 `TINY_PG_URL`、`TINY_S3_URL`、`TINY_BUCKET`、`TINY_S3_ID`、`TINY_S3_SECRET`，可选 `TINY_REDIS_URL`。启动迁移使用事务级 advisory lock。不要把凭据写进仓库。`/health` 报告数据库模式、模型及 Redis 连接状态，不能证明对象服务与 Worker 可用。

### 三个故障窗口

| 实验 | 故障发生的位置 | 可以观察的证据 |
|---|---|---|
| `npm run experiment -- zombie-worker` | A 过期，B 接管，A 仍尝试提交 | A 的对象可以上传，但 `owned` 同时检查状态、epoch 和截止时间，读到的仍是 B 的内容 |
| `npm run experiment -- object-failure` | 对象读取第一次失败、写入失败、用户又取消 | 读操作重试一次。PUT 未成功就不切换指针，取消后无法发布终态 |
| `npm run experiment -- crash` | CLI 已经改写真实文件，结果尚未提交 | 重新启动后标记 `interrupted`，不盲目重放。云端只对未发布的临时副本允许重放 |

[对象清理](../src/infra/objects.ts)先登记再上传，随机键配合 S3 条件创建或文件排他创建。Control 每分钟扫描一次，跳过当前指针及运行中的当前 epoch，每轮最多清理 32 个超过一小时的旧对象。对象服务暂不可用时，前 7 个 epoch 可以保留审批等待租约到期，第 8 个及之后遇到同类故障会失败。模型调用、沙箱与上传均在 SQL 事务外。这里没有对外部副作用作恰好一次保证。

## 4　观测和评测

**Tiny Langfuse** 将任务和评测放在一个列表中。点开任务，按 epoch 找到模型提议，再沿工具调用查看结果。`checks` 是练习复核，`assertions` 是评测断言，`human` 是用户最新的人工分与备注。评分范围 0 到 1，同一 Trace 的同名评分更新原值。这里没有跨团队权限、评分历史和 OTLP 接收器。

**Tiny Promptfoo** 从 [suite.yaml](../eval/suite.yaml) 开始。[编译器](../src/observability/promptfoo.ts)检查输入并展开模板，[执行器](../src/observability/evals.ts)在 Control 中串行生成，每格记录生成和断言两个 Span。浏览器保存批次及原始配置，离线 CLI 只打印结果。每个 Control 同时处理一批，单批上限 24 格。断言支持 `equals`、`contains`、`not-contains`、`is-json`，每格最多 8 条。得分等于满足的比例，全部满足才通过。

示例的 `offline:echo` 原样返回字符串，`offline:upper` 将字母转成大写。两者都是确定性基线。在启动 Lab 时配置了本机模型，才可以添加 `local`。它只发送渲染后的用户输入，不带编程提示和工具描述，模型请求失败或返回工具会标记失败。模板只做字符串替换，不能运行 JavaScript 或读取外部文件。

**动手改一次。** 将示例的 `contains` 换成只检查小写键名的规则，把输入改为数字字符串 `'123'`。先预测 `is-json` 会在哪几格通过。提示一下，JSON 的顶层也可以是数字。运行后从 Trace 检查每条断言，再与上一批对照。

### 断点、回放与执行权

[三维调试](../web/scripts/debugger.js)按 Run 打开。`tiny_debug_frames` 保存阶段、步数、epoch、检查点键和过滤后的局部变量。队列、领取、审批和终态跟事件一起提交。运行中的采集点通过 [recorder](../src/observability/debug.ts) 校验租约，并以短事务写入。恢复始终使用 `tiny_runs.snapshot` 指向的对象。调试记录不参与恢复，旧对象被回收后，只有采集过的字段仍可查看。

[循环](../src/core/runtime.ts)在 `reserve`、`recover`、`compare`、`pending`、`result`、`saved`、`stop` 七处允许等待。`tiny_debug_controls` 记录当前 epoch 的断点、单步标记、等待帧和超时。调试控制请求必须匹配当前执行权和等待帧，重复点击旧帧会收到 409。等待期间每 200 毫秒检查一次，不占用数据库连接，正常续租、取消和接管机制仍生效。120 秒后自动继续。接管使用新 epoch，之前设置的断点不跨领取生效。审批、用户打断和调试等待是三个独立状态。

主决策请求采集实际模型协议的请求体。流式响应保留可见字段的前四帧和最后两帧，并注明省略数量。非流式响应只取解析后的字段，不采集请求头、内部思考或上游错误正文。独立的摘要请求、子任务、离线脚本和显式选择技能不作为主决策网络报文展示。大字段有长度上限，常见凭据会过滤。记录仍可能含项目源代码、用户内容和工具结果，只在可信本机使用。

## 5　接口速查

| 方法与路径 | 用途 |
|---|---|
| `GET /runtime` | 读取当前 `revision`、`config`、出厂设置 `defaults`、有效范围 `bounds` 和模型标识 |
| `POST /runtime` | 提交 `{revision, config}` 完整配置。成功返回新版本和设置，过期版本返回 409，字段无效返回 400。[参数说明](runtime.md#settings) |
| `POST /runs` | 示例 `{"mode":"agent","task":"解释这段代码","files":{"math.js":"const n = 3"}}`。显式 `exercise` 使用固定脚本，必传 `Idempotency-Key`。可选 `permission` 为 `ask`（默认）或 `read-only`。加 `session` 即可跨轮。可用 `runtimeRevision` 指定预期的配置版本，已过期的新请求会返回 409 |
| `GET /runs`、`GET /runs/{id}` | 最近 100 个任务（列表只返回前 2,000 个字符），或单次运行的事件、用量、路由尝试、权限与当前副本。`runtime` 返回本轮的有效设置，`session` 另含会话工作区 |
| `POST /runs/{id}/approve` | `{"id":"当前 approval.id","allow":true}`，拒绝用 false |
| `POST /runs/{id}/pause`、`POST /runs/{id}/resume` | 请求体如 `{"epoch":1}`，取自详情。保留已提交的提案、决定和预算 |
| `POST /runs/{id}/cancel` | 请求体 `{}`，终止当前未结束任务，不能恢复 |
| `POST /runs/{id}/undo` | 请求体如 `{"revision":2}`，路径使用会话当前的 `head`。有活动任务时拒绝 |
| `GET /runs/{id}/events` | SSE，持久事件支持 `Last-Event-ID`，临时文本为 `event: delta` |
| `GET /runs/{id}/inspect?kind=pg` | [运行透视](live-flow.md)按任务查看 PG 记录，其他数据源可传 `objects`、`sandbox`、`redis`。`guidance` 供三维调试查看项目资料 |
| `POST /runtime/preview` | 用未保存的配置对两组固定问答做本地预算试算，不创建任务 |
| `GET /runs/{id}/files`、`GET /runs/{id}/download` | [Agent 工作区](project.md)指定轮的文件映射或 tar.gz。加 `?head=1` 改读会话当前已发布版本 |
| `GET /runs/{id}/flow` | [数据流观测](live-flow.md)，对照调度、租约、沙箱、消息、存储写入及读取记录 |
| `GET /runs/{id}/context/{step}` | 按需读取本步消息、工具声明、估算与实际用量 |
| `POST /runs/{id}/step` | 提交 `epoch`，从暂停点继续到下一次工具完成。创建任务时 `debug` 可选 `normal`、`step`、`handoff` 或 `inspect`（首步调试暂停） |
| `GET /runs/{id}/debug?after=0` | 增量读取最多 512 个帧索引。`?frame=序号` 只读该 Run 的一帧。`GET /debug/sources` 返回固定文件列表的当前源码 |
| `POST /runs/{id}/debug` | 提交 `{epoch,held,action,points}`。`held` 为等待帧号或 `null`，`action` 可选 `pause`、`step`、`continue`、`breakpoints`，`points` 为断点阶段数组 |
| `GET /library/memory` 与对应子接口 | [记忆管理](long-memory.md)含审批、更正、撤回、索引和混合召回 |
| `GET /traces`、`GET /traces/{id}` | 最近 100 条记录或一条完整 Trace |
| `POST /traces/{id}/score` | `{"value":0.5,"comment":"键名发生了变化"}` |
| `GET /batches`、`POST /batches`、`GET /batches/{id}` | 加载样例与最近 20 批，提交 `{"config":"YAML 文本"}`，按 ID 查看 |
| `GET /memory`、`POST /memory` | 读取、按 revision 写入或清空便签 |
| `GET /library`、`POST /library/{prompts,docs,approve,retrieve}` | 提示版本、资料草稿、确认与检索预览 |

**发起两轮**　在 `POST /runs` 请求体里加 `"session":{"id":"a1a3bd59-01d2-4844-b09a-e60554a789c9","revision":0}`，每个新会话生成自己的 UUID。第一轮成功发布后，从详情读取 `session.id` 与 `session.revision`，沿用这两个值，用新幂等键提交下一轮。一次网络重试必须复用原来的请求体和键。状态或版本冲突返回 409，重新读取详情。省略 `session` 的请求为独立运行。控制台显式传 `mode`。接口兼容旧调用，省略模式时已配置生成模型的服务默认用 Agent，显式离线服务用练习。离线服务拒绝 `mode: agent`，返回 503。

## 6　把范围控制在能读懂的程度

一次任务对应一条 Run，用幂等键代替独立 inbox 表。即时文字通过 Pub/Sub 转发，短期 Redis Stream 只记录事件类别。S3 或 OSS 存放压缩快照与较大的请求记录。对象回收由数据库登记表驱动。支持按父链恢复会话、撤销分支、按需存取大输入和从检查结果提取记忆。未部署 Webhook Outbox、远程环境隧道或通用聊天蒸馏。扩展前先写出希望验证的失败场景，再决定是否需要独立服务。
