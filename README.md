# Tiny Agent

**用自己的问题和项目文件跑一次 Agent，再沿着实际消息、工具回执和检查点读懂它。**

默认控制台使用本机 Ollama 的 `qwen3:4b-instruct`。可以直接对话，也可以导入多文件副本，逐次审批编辑，下载结果，继续对话或撤销。模型不可用时会明确提示。固定 `sum.js` 脚本留在「离线练习」，专用于复现相同的审批和接管步骤。

**试试同一个 Runtime 如何处理个人日程。** 运行 `npm run lab` 后，打开[个人助手](http://127.0.0.1:4317/#personal)，点「模拟收到通知」，核对路程和时间后批准，再用相同时段试一次。离线体验可以单步观察工具、审批和冲突处理，接入模型后可以用自然语言预约。详见[个人助手实验](docs/personal.md)。

[零基础入门](docs/beginner/README.md) · [项目工作区](docs/project.md) · [运行透视](docs/live-flow.md) · [上下文工程](docs/context-engineering.md)

[技术方案](docs/technical-plan.md) · [Runtime 第一课](docs/runtime.md) · [记忆设计](docs/decisions/0001-memory.md) · [沙箱设计](docs/decisions/0002-sandbox.md) · [服务与接口](docs/cloud.md) · [开源项目调研](docs/research.md)

**从一个可以调整参数的实验开始。** 运行 `npm run lab`，打开[运行配置](http://127.0.0.1:4317/#runtime)，点「试算 20 轮与 240 轮」。切换 8K、32K、128K，比较前后 Token、原文区和摘要。原理与面试讲解在[上下文工程](docs/context-engineering.md)。

| 想观察的行为 | 在控制台怎么做 | 代码与实验 |
| --- | --- | --- |
| 单步、审批与换 Worker | Agent 对话 → 连续运行 → 每个工具后暂停，或首次租约到期。展开执行检查器 | `npm run experiment -- debug` |
| 计划和子任务 | 运行配置中启用 `update_plan`，将 `delegate_agents` 设为逐次审批，新建离线任务 | [计划与子 Agent](docs/orchestration.md) |
| 记忆和检索 | 离线练习成功修复后进入「长期记忆」，确认、检索、更正、撤回同一条证据 | [向量与关键词](docs/long-memory.md) |
| 隔离命令 | 显式配置后端，再启用 `run_shell`。每一条命令单独审批 | [Seatbelt、Firecracker 和 NAS](docs/sandbox-providers.md) |
| 双 Worker 与外部存储 | 有 Docker 时执行 `npm run cloud:check`，使用独立临时项目 | [PostgreSQL、Redis、S3 与 OSS](docs/cloud-integration.md) |

**先读懂一次修复，再打开 Lab。** 下载仓库后，用浏览器打开[六个案例读懂运行原理](docs/workshop.html)。每讲都给出结论、执行过程、源码片段、实验观察和面试示范。第一讲从「换了 Worker，为什么还停在第 4 步」开始。技术方案区分本机验证、独立服务验收和部署前提。

**沿两条线读项目。** [交互总图](web/execution.html)可以切换打断、撤销和模型切换的逐步演示。

- **Runtime 内部**　先读[工具权限与循环保护](docs/runtime.md)，再跟着[会话工作区](docs/decisions/0003-session-workspace.md)看审批接管与连续两次撤销。
- **配套服务**　对照[沙箱生命周期](docs/decisions/0004-sandbox-lifecycle.md)、[模型路由](docs/decisions/0005-model-gateway.md)和[存储与观测](docs/cloud.md)，最后用[部署拓扑](docs/session-routing.html)推演故障。

## 第一次运行

在 macOS 或 Linux 上安装 Node.js 24 的最新维护版本，在仓库根目录执行。

```sh
npm ci --ignore-scripts
# 本机 Ollama 运行后，首次使用下载一次模型
ollama pull qwen3:4b-instruct
npm run lab
```

打开 [Agent 对话](http://127.0.0.1:4317/#runs)。也可[指定已有的本机模型](#local-model)。没有生成模型时，`TINY_MODEL=offline npm run lab` 可以运行离线练习和预算模拟。按 Ctrl+C 关闭服务。Lab 使用 Unix socket，同一数据目录一次启动一个实例。重启后会话和审批仍保留。

1. 输入「你好」，在回复下方打开[运行透视](http://127.0.0.1:4317/#flow)，对照用户消息和模型回答。直接回答时无需启动沙箱。
2. 新建对话，点「写一个小工具」并发送。核对待审文件，批准后检查 `write_file` 和 `check_js` 的实际回执，点击文件名预览，下载副本到本机。模型可能采用不同步骤，不能只凭回答判断验证是否通过。
3. 继续同一会话，问「读取你刚才创建的函数，解释它对多个空格会怎样处理」。打开「运行透视」，在「Message 列表」对比两步的消息和工具声明，在「窗口」对比估算和上报用量。
4. 用「新对话」导入自己的小项目。第一轮可先设只读，第二轮再申请修改。工作区只包含选入的文本副本，不会写回原路径。最多 200 个文件、单个 256 KiB、合计 2 MiB。会话和 Trace 会持久化，请勿导入私密内容。

**跟着源码单步执行。** 在「Agent 对话」或「离线练习」选择「三维调试 · 首步暂停」，发送任务。点「执行一步」推进 Worker，点「上一帧」只回看记录。也可打开[三维调试](http://127.0.0.1:4317/#debug)选择已有运行。暂停 120 秒后自动继续，写入审批仍需由你确认。详见[调试实验](docs/beginner/02-runtime.md)。

**查看数据如何移动。** 发一条较长的消息观察流式生成，再点「运行透视」。同一次运行可切换 Message 列表、Worker、沙箱、PG、Redis、OSS 和窗口。已安装 Redis 时，用 `TINY_LAB_REDIS=redis-server npm run lab` 启动本次 Lab 专用的临时 Redis，关闭时释放。默认仍可用 PGlite 与本地对象目录独立运行。

**给项目添加约定。** 新对话 → 项目文件 → 指令、记忆与 Skills。可创建 `AGENTS.md`、`MEMORY.md` 和 `skills/<name>/SKILL.md`，或直接导入项目目录。用 `/review-code 请检查入口文件` 调用名为 `review-code` 的自定义技能。详见[项目记忆入门](docs/beginner/04-memory.md)。

想用同一任务核对答案时，运行 `npm run agent:check`。它启动临时 Lab 并调用真实的本机模型，只允许一次符合预期的乘法修正，核对检查结果和撤销后的文件。与日常会话分开，模型表现不符时退出失败。

### 按固定步骤学习服务机制

1. **[离线练习](http://127.0.0.1:4317/#exercise)**　保持默认配置，点「运行练习」。第 4 步会提议把 `a - b` 改成 `a + b`。点「打断」，刷新后「继续执行」，仍需亲自批准。第 6 步可看到 `Verified both cases.`。再次运行练习时会检查已修好的加法。撤销后能回看旧记录。
2. **[Tiny Langfuse](http://127.0.0.1:4317/#traces)**　点开已批准的任务。找到两次 Worker 认领之间的等待，点 `check_js` 查看修复前后的结果。`checks` 是只读子 Agent 的复核分。写一条人工评分，重新打开它。
3. **[Tiny Promptfoo](http://127.0.0.1:4317/#eval)**　运行示例。两种提示乘以两种提供商，预期 **1/4 全通过**。点开 0.50 分的格子，检查为什么 `{"TEXT":"HELLO"}` 能解析成 JSON，却不能满足小写约束。回到原批次，改一条断言再跑。
4. **[提示与知识](http://127.0.0.1:4317/#library)**　把「sum 需要覆盖负数」加为草稿，检索 `sum`，确认收录后再次检索。保存一版新提示，重新提交任务，在检索 Span 对比版本和来源。离线决策仍按原脚本执行。

5. **[运行配置](http://127.0.0.1:4317/#runtime)**　把最大决策轮数改成 3，保存后新建会话。对照「本轮配置」和 Trace，可以看到任务在第 3 步检查后停止，来不及申请编辑。恢复默认后记得保存。系统提示词作用于本机模型，离线脚本只演示流程。详见[配置如何生效](docs/runtime.md#settings)。

## 三种运行方式

| 入口 | 执行与存储 | 适合观察 |
|---|---|---|
| `npm run lab` | 同进程 Control 和 Worker、PGlite、文件、进程内事件，独立 envd | 审批、恢复、记忆、观测和评测 |
| `npm run cloud` | Docker Compose，Control、两个 Worker、PostgreSQL、Redis、SeaweedFS S3，按需创建 envd | 竞争认领、跨进程接管、降级与对象回收 |
| `npm run demo` | [可选 CLI](docs/design.md)、SQLite、临时目录、MCP 子进程 | 一次工具调用经过哪些检查 |

Compose 默认用离线练习验证基础设施。要直接使用本机 Ollama，请使用 Lab。Lab 与 Cloud 默认共用本机端口 4317，请先关闭其中一个。Cloud 只需本机 Docker Compose，停止用 `npm run cloud -- down`，数据卷会保留。可用 `npm run cloud -- redis-off` 和 `npm run cloud -- redis-on` 做降级实验。集群细节见[服务篇](docs/cloud.md)。

```mermaid
flowchart TB
    UI["Console · 任务 / 知识 / Trace / 评测"] <-->|HTTP 与 SSE| C[Control]
    C <-->|会话、任务与事件| PG[(PostgreSQL)]
    C -.->|提交与审批通知| R[(Redis)]
    R -.->|事件提示与文字增量| C
    C <-->|进程内评测| E[离线基线或 local 纯文本模型网关]
    C <-->|读取与清理| S[(S3 / OSS)]
    W["Worker × 2 · Harness"] <-->|租约与快照指针| PG
    R -.->|唤醒| W
    W -.->|状态通知与文字增量| R
    W <-->|不可变快照| S
    W <--> L[模型网关]
    W --> Context["Token 预算 · 摘录 / 模型摘要"]
    W --> Team["计划 · 只读子 Agent"]
    Team --> L
    W --> Shell["逐次审批 · Seatbelt / Firecracker"]
    Shell -.-> NAS["可选 NAS 版本缓存"]
    C --> Memory["记忆审核 · 关键词与向量检索"]
    Memory --> PG
    W --> Skl[内置技能]
    W --> D["envd · 按需启动，读写会话副本"]
    W --> V["离线练习的只读复核"]
    D --> M["MCP stdio"]
    V --> M
    M --> Q["QuickJS WASM"]
```

## 从问题读源码

`npm run experiment` 列出 20 个小实验。可以从 `npm run experiment -- zombie-worker` 开始。过期的 A 即使上传了对象，也无法覆盖 B 提交的内容，原因见下表的租约检查。

| 问题 | 源码 | 实验参数 |
|---|---|---|
| 调低步数或关掉编辑，旧审批还有效吗 | [配置校验](src/cloud/settings.ts) · [运行配置面板](web/runtime.js) | `settings` |
| 打断、拒绝、取消、撤销分别改变什么 | [会话](src/cloud/sessions.ts) · [状态切换](src/cloud/db.ts) | `conversation` |
| 模型忙时如何切换，实际调用了谁 | [路由](src/router.ts) · [网关](src/gateway.ts) | `routing` |
| 沙箱 ID 怎么分配，旧回执会关闭新沙箱吗 | [绑定与回收](src/cloud/sandbox.ts) | `sandbox-id` |
| 换着参数绕圈，运行何时停止 | [循环](src/runtime.ts) · [上下文压缩](src/context.ts) | `loop` |
| 工具执行后进程消失，再次启动会重放吗 | [SQLite](src/store.ts) · [权限与替换](src/workspace.ts) | `crash` |
| 谁加载技能，谁能访问宿主文件 | [工具](src/tools.ts) · [技能](skills/fix-js/SKILL.md) · [MCP](src/mcp.ts) · [沙箱](src/check-server.ts) | `sandbox` |
| 便签如何隔离，旧任务会用新资料吗 | [本机记忆](src/store.ts) · [项目知识](src/cloud/knowledge.ts) | `memory`、`retrieval` |
| 等待时能关掉 Worker 吗，旧 Worker 还能提交吗 | [控制面](src/cloud/control.ts) · [租约](src/cloud/db.ts) · [执行面](src/cloud/worker.ts) | `handoff`、`zombie-worker` |
| 上传中断后读哪份数据 | [对象与回收](src/cloud/objects.ts) | `object-failure` |
| 只读复核如何限制权限和预算 | [envd](src/cloud/envd.ts) · [子 Agent](src/learning.ts) | `subagent` |
| 文本增量、用量和 Trace 有何区别 | [网关](src/gateway.ts) · [信号](src/cloud/bus.ts) · [观测](src/cloud/trace.ts) | `stream` |
| 两条断言只满足一条算几分 | [编译与打分](src/promptfoo.ts) · [批次](src/cloud/evals.ts) | `promptfoo` |

```sh
npm run check                         # 类型、脚本语法、模块与端到端测试
npm run eval                          # 只跑修复行为评测
npm run promptfoo                     # 无需启动数据库，打印离线矩阵
npm run promptfoo -- eval/suite.yaml --strict  # 示例有意含失败项，退出码为 1
```

<a id="local-model"></a>

## 切换本机对话模型

只在你已安装模型且信任本机推理服务时启用。将 `MODEL` 设为支持工具调用的 Ollama 模型名，或使用 `openai:模型名` 连接兼容 Chat Completions 的本机服务。默认地址分别为 `127.0.0.1:11434` 和 `127.0.0.1:1234`，可用 `OLLAMA_BASE_URL`、`OPENAI_BASE_URL` 更换回环地址。网关不携带密钥，不跟随重定向。推理服务自身的转发和日志由使用者控制。

```sh
TINY_MODEL="$MODEL" npm run lab
```

要指定主模型和备用模型，见[命名路由配置和失败条件](docs/decisions/0005-model-gateway.md)。Lab 通过浏览器导入副本，CLI 可以直接指向无敏感内容的练习目录。每次替换都需在终端输入 `yes`。没有交互终端则拒绝。`RUN_ID` 取自启动时打印的标识。

```sh
npm start -- remember ./example "检查函数时包含负数用例"
npm start -- run ./example "$MODEL" "读取 sum.js，修复加法并检查 sum(2,3) 和 sum(-2,2)"
npm start -- trace ./example "$RUN_ID"
npm start -- resume ./example "$RUN_ID"
npm start -- memory ./example
npm start -- forget ./example
```

## 适用边界

- 本机单用户实验。控制台没有账户体系，请勿暴露到公网。数据库、对象、Trace 和评测可能含明文任务、提示、资料、代码和输出。Lab 默认保存在 `~/.local/state/tiny-agent/lab`，可通过 `TINY_LAB_DIR` 改目录。CLI 按项目路径分区。删除便签不会清除历史快照。
- CLI 限定小型 JS、TS、Markdown 与文本文件。隐藏路径、符号链接和硬链接文件被拒绝。不要对有敏感内容或被其他进程并发修改的目录运行。
- 默认沙箱支持同步纯 JS。MCP 服务和 envd 属于受信宿主代码。隔离 Shell 需额外部署并逐次批准，工作区仍限练习副本。未开放第三方 MCP 自动启动、多租户隔离或生产鉴权。
- Tiny Langfuse 和 Tiny Promptfoo 是受开源项目启发的教学实现。数据模型、API 和 YAML 只覆盖这里演示的能力。离线脚本的结果不能用于判断模型能力。

## 参与开发

使用 Node.js 24，运行 `npm ci --ignore-scripts` 安装依赖。提交变更前运行 `npm run check` 和 `npm run demo`。修复问题时，请附上复现步骤和回归测试。分享截图、日志或测试数据前，请先移除凭据、私人消息和项目源码。

由 [@iamroylim](https://github.com/iamroylim) 维护，采用 [MIT 许可证](LICENSE)。
