# 运行透视

从侧栏进入「运行透视」，在顶部选择任务。自动刷新每 2.5 秒读取一次，可关闭后手动刷新。页签切换保留当前任务。「返回任务」打开 `#run=<run-id>`，「三维调试」打开同一任务的 `#debug/<run-id>`。

## 页签和深链接

| 页签 | 深链接 | 可核对的内容 |
| --- | --- | --- |
| Message 列表 | `#flow/<run-id>`、`#flow/<run-id>/messages` | 左侧是本轮任务、已提交的工具交换和最终答复。右侧按步骤查看留存的模型请求消息和工具声明。 |
| Worker | `#flow/<run-id>/worker` | 当前持有者、租约截止时间和历史领取记录。运行状态、租约和领取记录均有效时才显示当前 Worker。 |
| 沙箱 | `#flow/<run-id>/sandbox` | 核对绑定和关闭回执，再切换查看生命周期、工具调用及回执、工作区文件。文件来自检查点或起始副本。 |
| PG | `#flow/<run-id>/pg` | 选择 `tiny_runs`、`tiny_attempts` 或 `tiny_dispatches` 等关联表，展开记录核对字段。Lab 使用 PGlite。 |
| Redis | `#flow/<run-id>/redis` | 查看 `tiny:live:<run-id>` 的 TTL、XLEN 和 XREVRANGE 记录。Stream 约五分钟无写入后过期。 |
| OSS | `#flow/<run-id>/oss` | 标出当前使用的本地文件系统、S3 兼容存储或阿里云 OSS。对照检查点指针，选择已登记的键读取解压后的对象。 |
| 窗口 | `#flow/<run-id>/window` | 按步骤查看 Token 用量、窗口分配和压缩结果。「预算模拟」使用合成对话和本地摘录，可试算不同窗口配置。 |

旧链接 `#context/<run-id>` 和 `#flow/<run-id>/context` 都打开窗口。`#flow/<run-id>/objects` 打开 OSS。`#flow/<run-id>/overview` 及未知页签打开 Message 列表。

## 读数范围

- 本轮记录来自 PG 和已提交的检查点。每步展示最后留存的一版输入，按请求中的消息顺序排列。离线练习和失败的请求可能没有送达模型。Message 最多显示最近 100 个步骤、每步前 120 条留档消息。长内容按预览上限裁切，窗口使用 PG 中持久保存的预算报告。
- `GET /runs/<id>/flow` 提供运行快照，Message 按需读取 `GET /runs/<id>/context/<step>`。窗口按需读取 `GET /runs/<id>`。PG、Redis、沙箱、OSS 使用 `GET /runs/<id>/inspect?kind=pg|redis|sandbox|objects`。三维调试里的「指令 · 记忆 · Skills」通过 `kind=guidance` 查看本轮开局资料与技能回执。
- PG 只接受固定表名。沙箱文件只能来自该运行的工作区副本。OSS 按运行的对象登记读取，登记先于上传。各来源分别读取，运行中的采样时间可以略有差别。原始详情分页，展示时过滤常见凭据。
- Lab 默认可在没有 Redis 的环境运行。配置 `TINY_LAB_REDIS=redis-server` 后，临时 Redis 使用私有 Unix socket，随 Lab 结束退出。Pub/Sub 正文不留历史，已有运行也不会补写信号。

## 本地验证

```sh
node --test test/flow.test.ts test/inspection.test.ts test/context-view.test.ts test/flow-panel.test.ts
node --check web/flow.js
node --check web/data-view.js
node --check web/context-view.js
npm run typecheck
```
