# Agent 的多文件工作区

[project.ts](../src/domains/project/files.ts) 将一个工作区表示为 `ProjectFiles = Record<string, string>`。键是工作区内的相对路径，值是完整的文件文本。空对象表示空工作区。Worker 可以用现有快照或用户明确提供的工作副本填充它。文件工具和导出都在内存中完成。

## 从浏览器到下一轮对话

用户点「选文件」或「选文件夹」后，[浏览器](../web/scripts/workbench.js)先在内存展示可导入清单。目录保留相对层级。单独选择多个文件时只取得文件名。发送第一条消息才会提交内容。浏览器和服务端共用[路径规则](../src/domains/project/path.js)，服务端独立复核整份工作区。

[Control](../src/control/server.ts) 将 `mode: "agent"`、用户原话、会话版本与文件映射交给 [submit](../src/infra/db.ts)。同一幂等键重试时核对文件摘要，忽略 JSON 键顺序差异。只有新会话能导入文件。`tiny_sessions.project_files` 为首轮基线，空对象代表空项目，NULL 留给原有练习。会话头存在时从已发布检查点取文件；还没发布或全部撤销时回到基线。原始输入保存在本机数据库，后续检查点保存在对象后端。

[Worker](../src/worker/runner.ts) 在模型决策前按权限筛选工具。允许直接列目录时，会在提示里附有限长度的路径清单。模型需要主动读文件才会拿到正文。项目工具在 [envd](../src/sandbox/envd.ts) 的内存工作区执行，JS 检查另外走独立 MCP 进程。审批期间没有长期占用的数据库连接或运行中的沙箱。恢复后校验提案，再验证 envd 返回的文件集与获准结果一致。普通对话可以一次回答，无须拉起 envd。

[会话](../src/control/sessions.ts) 发布成功后，控制台右侧按会话头展示下一轮会读到的文件。打断可以继续，取消或失败不会推进会话头。撤销只回退当前分支，历史记录、Trace 和对象可能仍保留。新会话隔离文件和对话，项目便签、已审核知识、配置与项目提示在这台单用户服务内共享。

## Worker 接入

1. 使用 `projectFilesSchema` 校验新工作区或恢复的快照。将 `projectTools` 中当前策略允许的函数提供给模型，并在执行时核对同一份工具清单。
2. 对 `edit_file` 和 `write_file` 调用 `proposeChange(files, call)`。成功结果为 `{ path, before, after }`，其中 `before` 和 `after` 都是完整文件文本。新建文件的 `before` 为空字符串，可通过 `Object.hasOwn(files, path)` 区分新建与覆盖空文件。无效提案返回 `{ error }`。
3. 把审批绑定到调用标识、工作区快照和完整提案。恢复等待中的调用时，基于当前快照重新生成提案并核对审批记录。串行发布同一工作区的修改，或在提交时校验快照版本，避免过期审批和并发写入覆盖后续内容。
4. 调用 `executeProjectTool(files, call, approved, signal)`。只有写工具收到严格的 `true` 才能应用修改。保存成功结果的 `files` 作为下一份快照，并按现有机制记录 `result`。只读操作、拒绝和错误均返回输入快照。写入成功返回新对象和更新内容的 SHA-256 `editDigest`。取消会抛出调用方的中止原因。

技能、计划、委派、审批记录、工具策略、快照持久化和下载权限由调用方负责。

## 模型工具

| 工具 | 参数 | 行为 |
| --- | --- | --- |
| `list_files` | `path?`、`offset?`、`limit?` | 递归列出排序后的工作区相对路径。根目录填 `.` 或省略。偏移从 0 开始，每页默认 50 条、最多 100 条，截断时返回续页偏移量。 |
| `read_file` | `path`、`startLine?`、`endLine?`、`startColumn?` | 首尾行都包含，从 1 编号，默认从起始行读取最多 100 行。正文保留原始换行。列从 1 开始按 Unicode 码点计数，输出截断时给出续读坐标。 |
| `edit_file` | `path`、`before`、`after` | 对现有文件做一次字面替换。旧片段必须恰好出现一次，重叠匹配也算多处。可用空的 `after` 删除所选片段。 |
| `write_file` | `path`、`content` | 用完整文本新建或覆盖文件，可新建空文件。同一内容的重复写入会返回错误。目录由文件路径隐式表示。 |
| `search_files` | `query`、`path?`、`limit?` | 对文件、目录或全工作区逐行做区分大小写的字面搜索。每个命中行返回首个命中的 `路径:行:列` 和附近文本，默认 30 条、最多 100 条。输出截断时可缩小搜索范围。 |
| `check_js` | `path`、`expression` | 使用现有 MCP 服务在新建 QuickJS 上下文中加载指定的 `.js`、`.mjs` 或 `.cjs` 文件，再同步求值。 |

文件列表、读取和搜索的每次输出最多 16 KiB。结果状态包括 `ok`、`denied` 和 `error`。未批准的写入及未知工具返回 `denied`，参数、路径、匹配、配额及 JS 求值失败返回 `error`。

## 路径和执行边界

- 路径用 `/` 分隔，整条路径最多 512 个 UTF-8 字节，每段最多 255 字节。支持常见源码、文档、JSON、纯文本和 `Dockerfile`、`Makefile`、`LICENSE` 等常见文件名。
- 路径校验拒绝绝对路径、空段、`.` 和 `..` 路径段、反斜杠、控制字符、隐藏项、常见凭据名称、原型键、`node_modules` 和 Windows 保留设备名。同一快照中的文件与目录冲突、大小写或 Unicode 规范化后的路径冲突也会被拒绝。
- 工作区最多 200 个文件，单个文件最多 256 KiB，全部文件内容最多 2 MiB。按 UTF-8 字节计量，内容须为合法 Unicode 文本且不能包含 NUL。文件名规则只根据路径判断。调用方应在工作副本进入 Worker 前排除正文中的凭据和其他私密数据。
- JS 检查沿用现有 MCP 与 QuickJS 的约束，单个源码最多 16 KiB，表达式最多 1 KiB，输出最多 4 KiB。求值器只加载选定的一个文件，按全局脚本求值，支持标量结果。常见 `console` 日志方法在客体内丢弃输出，求值表达式才是返回值。`ok` 只代表执行成功，布尔断言还要看返回的 `true` 或 `false`。跨文件导入、Node API 和完整项目测试超出检查范围。客体没有宿主文件或网络接口。为了便于 Worker 持久化文本，检查结果中的 NUL 显示为 `\0`，孤立代理码元显示为 Unicode 替换字符。

## 导出与验证

`projectDownload(files)` 对整个快照重新校验，在内存中返回 `.tar.gz` 的 `Buffer`。归档使用常规文件条目及 POSIX PAX 长路径，保留 UTF-8 路径和文本内容。空工作区会生成合法空归档。`GET /runs/{id}/download` 导出本轮检查点，附加 `?head=1` 取会话当前文件。下载采用 `application/gzip` 和 `.tar.gz` 文件名，用户可用 `tar -xzf project.tar.gz` 解包。

运行 `node --test test/project.test.ts test/project-agent.test.ts test/mcp.test.ts`，覆盖路径、配额、审批、局部读取、字面搜索、真实 MCP 检查和归档格式。
