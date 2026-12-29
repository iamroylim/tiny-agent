# ADR 0004 · 沙箱 ID 怎么匹配，什么时候销毁

[技术方案](../technical-plan.md) · [交互演示](../../web/execution.html) · [隔离边界](0002-sandbox.md) · [工作区版本](0003-session-workspace.md) · [模型网关](0005-model-gateway.md)

**决定**　Lab / Cloud 为每次认领按需创建一个本机 envd 进程。用 `(run_id, epoch)` 找到它的 `sandbox_id`。等待人、执行完毕和异常退出都会尝试回收。下一位 Worker 从持久化的源码和提案重建副本。默认不保留跨轮进程。

## 1　跟踪一条批准

`npm run experiment -- sandbox-id` 实际启动本地进程和临时 PGlite。下表用 A、B 和短编号代替真实 UUID。

| 时刻 | 任务与步骤 | 执行者 | 沙箱 | 可观察的变化 |
| --- | --- | --- | --- | --- |
| 载入技能 | R / 1 | A，epoch 1 | 空 | Worker 读取受信技能，不启动 envd |
| 读取、验证 | R / 2、3 | A，epoch 1 | #101 | 第一次文件调用登记并启动子进程。两次调用分别创建临时目录 |
| 等待批准 | R / 4 | A 退出执行 | #101 回收 | 先保留 pending，关沙箱，再提交 waiting 与原始差异。释放租约 |
| 批准后重领 | R / 4 | B，epoch 2 | #104 | 对照 R/4 的路径和替换前后文本。用旧检查点的源码准备新副本 |
| 验证后回答 | R / 5、6 | B，epoch 2 | #104 回收 | 先关闭主任务沙箱，再用独立 MCP 路径复核，最后提交终态 |

**为什么第 4 步可以换 ID？** 批准确认的是那条具体编辑，沙箱只负责执行。把 `sandbox_id` 或 `epoch` 算进审批编号，B 就无法兑现 R/4。只校验 `run_id` 又可能把同一任务中另一次编辑放行。

## 2　五种身份分别解决什么问题

| 维度 | 来源 | 检查点 |
| --- | --- | --- |
| `run_id` | Control 收件创建 | 固定任务和当前源码指针 |
| `epoch` | PG 每次认领自增 | 校验 running、未过期租约与本次执行权 |
| `call_id` | Runtime 生成 `run_id/step` | 与当前步数核对，编辑还要匹配审批内容。envd 缓存命中要比对完整输入 |
| `sandbox_id` | Worker 分配随机 UUID，首个文件调用时登记 | 同一次认领只允许第一次绑定或沿用同一 ID。唯一索引禁止不同记录重用 ID |
| `session_id + generation` | 未来跨轮及常驻环境实验 | 只在复用远程实例时需要独立绑定代数。新 Run 的 epoch 从头计数，不能用它比较两个 Run 的新旧 |

模型、浏览器和技能都没有选择沙箱 ID、主机、镜像或挂载点的接口。本机通过闭包持有与子进程独占的 IPC 通道，数据库负责核对绑定。知道 UUID 无法取得 IPC 通道或编辑权限。

## 3　创建、执行和回收

```mermaid
stateDiagram-v2
    [*] --> Unbound: 认领
    Unbound --> Bound: 第一次文件调用，PG 条件登记
    Bound --> Active: 事务外 fork
    Active --> Active: 同一认领，按次重建副本
    Active --> Closing: 等审批 / 结束 / 异常 / 停止
    Bound --> Closing: 启动失败
    Closing --> Closed: 子进程已退出，目录已清理，回执已写入
    Closing --> Unknown: 回收或回执失败
    Unbound --> [*]: 只有文本或技能
    Closed --> [*]
```

1. [Worker](../../src/worker/runner.ts) 为认领创建一个轻量句柄。首个文件调用才经过 [sandbox](../../src/sandbox/binding.ts) 绑定。[owned](../../src/infra/db.ts) 在短事务内锁住任务，核对租约。再检查 Attempt 仍活跃、当前 step 一致、未关闭且 ID 为空或匹配。不同 ID 的第二位竞争者拿不到绑定。
2. 退出事务后调用 [startEnvd](../../src/sandbox/envd.ts)。它创建独立工作根，空环境派生 Node 子进程。每个文件动作只拿到此次源码、调用与允许编辑的布尔值。执行后清理此次目录，结果重新由 Worker 发布。一次进程可以处理多个目录。
3. 关闭时先禁止新调用，等已发出的绑定检查结束，再断开 IPC。子进程收到断连会取消在途 MCP 检查，原有 8 秒兜底限制仍在。正常关闭等待进程退出并清根目录，重复关闭复用同一个 Promise。`finally` 负责遗漏的异常路径。
4. 收尾只更新原 `run_id + epoch + sandbox_id` 对应的 `sandbox_closed_at`。即使 B 已接管，A 的迟到回执也不能关闭 B。旧进程跑完一次计算仍可能发生，[发布](../../src/infra/objects.ts)要再校验 PG 执行权。
5. 用户取消先改 PG，再发取消提示。Worker 收到提示后检查租约，通知丢失时仍有心跳。续租失败或 Worker 正常停机则停止派发并中止在途请求，未取消的 Run 留待租约到期后接管。流式文字和已发出的模型请求无法撤回。

**如何判断进程是否真的回收？** 打开 Tiny Langfuse 的 Worker 节点，查看 `sandboxId / boundAt / closedAt`，再点工具节点核对 `sandboxId`。三个字段都为空代表没有登记。只有登记时间说明尚未确认关闭，可能仍在运行、启动失败、进程被强杀或回执写入失败。不能仅凭租约过期认定物理资源已释放。

```sql
SELECT run_id, epoch, worker, outcome, sandbox_id, sandbox_bound_at, sandbox_closed_at
FROM tiny_attempts
WHERE run_id = $1
ORDER BY epoch;
```

**当前边界**　没有常驻空闲池、虚拟机暂停或后台扫描宿主目录的守护服务。父进程被强杀时不能保证清完根目录，也不能通过旧 PID 猜测该杀哪个进程。envd 是受信进程，只有指定 JS 在 QuickJS 中受限执行。详见[沙箱边界](0002-sandbox.md)。

## 4　将来复用远程沙箱时怎样管理

对照 [E2B 的超时、暂停和恢复](https://docs.e2b.dev/sandbox/persistence)及 [Daytona 的自动停止、归档和删除](https://www.daytona.io/docs/en/sandboxes/)，把计算资源和工作区版本分开。只有冷启动实测值得优化，才引入这条路径。下列状态与协议均为扩展设计。

| 操作 | PG 中的控制动作 | 事务外的执行与补偿 |
| --- | --- | --- |
| 首次申请 | 按会话锁定，分配单调 generation 和唯一创建请求 ID，写 creating | Provider 按请求 ID 幂等创建。超时先查询和对账，避免重复创建 |
| 绑定完成 | 只允许当前 generation 与请求 ID 将 creating 改为 ready，登记真实实例 ID | 已过期的创建结果只清理精确的旧实例，不能覆盖新记录 |
| 重用 | 检查会话归属、ready、generation、环境与工作区版本，原子登记使用中 | 每次调用使用独立写层。旧进程碰不到新版本可写目录 |
| 等待或空闲 | 记录最后使用时间。扫描器依据数据库时间、活跃调用和闲置期限决定回收 | 默认销毁可重建实例。暂停只用于明确需要保留进程状态的环境 |
| 销毁 | 先撤销路由，保留旧实例 ID、generation 和销毁意图，再允许新一代创建 | 按旧实例 ID 幂等删除，确认不存在也算成功。失败保留意图重试，旧回执禁止清新绑定 |
| 节点失联 | 失效旧绑定并提高代数，阻止迟到请求继续使用 | 当前 Run 有检查点则先恢复自己的进度，否则从会话基线重建。后台再核对孤儿实例 |

**谁验租约？** 受信 Control 持有数据库连接。未来 Host 经认证的内部接口向 Control 核对当前绑定和一次调用的授权，验证失败或不可达就拒绝启动。Host 和 Guest 都无需业务库凭据。授权之后可能发生取消，故执行仍在独立副本，持久化依然要再过一次 PG 校验。Redis 只缓存地址，不能发放执行权。

**面试示范**　我会让第一个 Worker 等待审批时退出，第二个 Worker 使用新沙箱重放同一个 R/4，然后让旧进程迟到。应看到两个不同沙箱 ID、一次生效的批准、一个最终版本。只演示进程重启，证明不了旧写入会被拒绝。
