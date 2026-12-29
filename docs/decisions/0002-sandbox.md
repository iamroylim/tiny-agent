# ADR 0002 · 从受限 JS 到独立执行环境

[技术方案](../technical-plan.md) · [运行时课](../runtime.md) · [记忆决策](0001-memory.md)

**状态**　已采纳。默认保留受信 envd、内置 MCP 和 QuickJS WASM。开放项目级测试前，先独立执行环境。[按次执行后端](../sandbox-providers.md)实现了 macOS Seatbelt 与 Linux Firecracker。后者的真实启动与回收需要单独在 KVM 主机验收。

## 1　先画出哪里有权执行什么

假设模型、练习源码、技能正文、记忆、MCP 的返回文本都可能给出错误建议。保护目标是宿主文件、执行凭据、其他任务副本和已提交状态。默认信任当前仓库的 Worker、envd、固定 MCP 服务及其依赖。若这个假设不成立，应更换执行边界。

```text
Worker 有数据库与对象存储访问权
  ├─ load_skill → 按名字返回受信目录已加载的正文
  ├─ list / read / edit / check → IPC → envd → 每次重建 sum.js 临时副本
  │                                       └─ check_js → MCP 客户端 ─┐
  └─ 主循环退出后的只读 review → 向 MCP 客户端传最终源码 ──────────────┤
              各自启动固定 Node 服务 ← stdio ────────────────────────┘
                     └─ QuickJS WASM → 同步求值 → 有界标量结果
```

- **授权**回答这次动作能不能做。只有固定路径的唯一替换可申请批准，Worker 根据当前调用决定是否允许编辑。模型生成的文本无法给自己授权。
- **进程和文件生命周期**回答在哪里运行、何时销毁。[envd](../../src/sandbox/envd.ts) 由 Worker 派生，传入空环境、空 execArgv 与专用工作目录。每次创建临时副本并清理。这个子进程仍使用宿主的操作系统能力，不能假定它无法读取宿主文件或访问网络。
- **协议**回答如何调用。[MCP stdio](https://modelcontextprotocol.io/specification/latest/basic/transports) 由客户端启动子进程。这里[固定可执行文件和服务路径](../../src/sandbox/mcp.ts#L24-L57)，连接、发现、调用后关闭。MCP 协议本身不隔离第三方程序。
- **代码求值**回答待测 JS 能拿到什么。[QuickJS 绑定](https://github.com/justjake/quickjs-emscripten)让宿主控制暴露的能力。本项目[每次创建新的运行时和上下文](../../src/sandbox/check-server.ts#L6-L43)，不提供 Node、文件或网络桥接。约束覆盖指定 JS 片段，不把整个 Node 进程或依赖变成不受信代码的通用安全容器。

### 三种“超时”为什么不能互换

| 层 | 现状 | 限制到什么程度 |
| --- | --- | --- |
| QuickJS | 求值预算约 200 ms，堆 8 MiB，栈 256 KiB | 中断检查及求值后检查针对客体 JS，不能当作整个进程的 CPU 或内存配额 |
| MCP 客户端 | 连接、发现、调用共用 3 秒信号。源码最多 16 KiB，表达式 1 KiB，输出 4 KiB | 限制受信服务交互与负载，不保证终止所有宿主后代进程 |
| envd | IPC 8 秒，最多 16 个在途请求、256 个缓存调用。输入超过 64 KiB 拒绝 | 超时会停止该 envd。Worker 仍持租约且错误抛回时尝试标记失败。下一次认领时[按需新建 envd](0004-sandbox-lifecycle.md)。复核直连 MCP 不经过这层 |
| Worker | 15 秒租约，约 5 秒续租 | 防过期发布。租约到期不等于旧进程已停止执行 |

**内存去重有多强？** envd 比对 `runId / epoch / callId` 和完整输入，同一缓存内可复用结果，更旧的 epoch 会被拒绝。进程重启、缓存淘汰和其他 Worker 不共享这一记录。系统靠可丢弃副本与 PG 条件发布保证最终可见状态。

## 2　什么需求值得升级

| 负载 | 选择和依据 | 放行前必须验证 |
| --- | --- | --- |
| 当前纯函数练习 | QuickJS + 受信 Node 封装，无额外服务 | 循环中断、栈堆、输出上限、无宿主桥接、前后调用互不污染 |
| 自己维护的仓库，需要固定测试命令 | 先实验独立、限额、无网的测试容器，或宿主系统进程策略。参考 [Codex 的沙箱设计](https://openai.com/index/inside-the-codex-sandbox/)与 [Claude Code 的 Bash 沙箱范围](https://code.claude.com/docs/en/sandboxing) | 明确所有实际执行入口。Shell 限制不会自动覆盖每个内置工具或外部服务。依赖预装，写入仅限一次性副本 |
| 来源不受信的完整项目、第三方 MCP、需独立客体内核的实验 | 在独立 Linux 执行节点验证 [Firecracker microVM](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) 或经过评估的托管环境 | 执行节点不持业务数据库和对象服务凭据，客体无默认出口，无其他租户挂载，限制 CPU、内存、任务数、磁盘和输出 |
| 不希望自行维护虚拟化宿主 | 可选托管沙箱。例如 [E2B 网络策略](https://docs.e2b.dev/network/internet-access)说明默认可出网 | 明确代码外发、费用、保留时间、出口策略和销毁证据。未经授权不上传仓库或启用云服务 |

**为什么当前 Compose 不等于每次执行独立沙箱？** [Compose](../../compose.yaml) 对应用容器使用只读根、移除 capabilities 和临时目录，但 Worker 持有数据库和对象访问配置，与这些服务在同一网络。它是应用部署边界。即便只允许执行固定的 `npm test`，项目自身的脚本和依赖仍可运行代码。把这条命令直接加到 Worker 工具列表会扩大信任范围。

## 3　Firecracker 实验怎样保持 tiny

Firecracker 是虚拟机监控器，microVM 是它运行的轻量虚拟机。常规路线需要可用的 Linux KVM、客体内核和根文件系统。macOS 不能原生提供这条 KVM 路径。Mac 默认继续跑 Lab，只有具备条件的独立 Linux 节点才验证此实验。无环境时明确返回能力不可用，禁止静默回退到宿主 Shell。

**授予的是一条具体命令。** `run_shell` 需要部署端显式选择后端、工具清单允许并逐次审批。不提供端口转发、镜像上传或持久 VM 池。

1. Worker 校验工具授权，选择被部署方允许的执行配置。请求只携带 `runId / epoch / callId`、已批准的命令和源码副本。宿主凭据、数据库地址和宿主路径不进入请求。模型无权选择镜像、挂载或网络参数。
2. 受信执行管理器按一次调用创建隔离环境，使用只读模板和一次性写层。首版不分配外网，使用受限通信通道传入输入并取回有界结果。公共镜像不带任务数据。自管环境还须遵循 [Firecracker 宿主建议](https://github.com/firecracker-microvm/firecracker/blob/main/docs/prod-host-setup.md)和 [jailer 的进程约束](https://github.com/firecracker-microvm/firecracker/blob/main/docs/jailer.md)。
3. Worker 把返回值当作不可信数据，校验请求标识、格式、大小和允许的输出。只读动作只能提交检查结果。成功的 Shell 调用只允许带回候选 sum.js，发布前独立复核仍在 QuickJS 中执行。
4. 超时、错误、取消和成功都要销毁执行环境。管理器独立设置到期回收，覆盖 Worker 崩溃的情况。Worker 发布前再次校验自己的租约。对同一请求重复返回不能重复发布。

**两种快照不可互换。** [虚拟机快照](https://github.com/firecracker-microvm/firecracker/blob/main/docs/snapshotting/snapshot-support.md)用于恢复客体执行环境，可能包含运行中的敏感数据。Run 检查点记录业务步骤、审批与源码。首版按次新建环境，即使未来复用干净的启动模板，也不能通过恢复 VM 取得提交权。

## 4　验收与面试追问

**现在可跑**　`npm run experiment -- sandbox` 检查新的 JS 客体、循环中断、栈堆上限。`npm run experiment -- subagent` 检查只读复核的动作、路径和预算。配合 [MCP 测试](../../test/sandbox/mcp.test.ts) 和 [envd 实现](../../src/sandbox/envd.ts#L110-L171) 读出每项断言的覆盖范围。

**未来环境必须单独验证**　使用无敏感内容的测试夹具，分别确认执行者拿不到宿主标记文件和服务凭据、不可连接测试内网与外网、不能看到上一次调用写入的标记、超时或取消后无残留环境、旧 epoch 结果不能发布。环境不可用时服务明确拒绝。记录冷启动、执行耗时和回收时间，避免把 VM 启动时间算到模型延迟上。

**面试示范**　固定测试命令只能限制启动入口，项目控制的测试脚本和依赖仍可以发起网络请求。执行环境需要独立限制出口，凭据留在 Worker。一旦 Worker 消失，由执行管理器按到期时间清理环境。
