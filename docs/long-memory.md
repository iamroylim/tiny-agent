# Tiny Agent 长期记忆

```text
已完成 Run → 提取有 Trace 证据的候选 → 人工确认 → 关键词 / 向量检索 → 新 Run 冻结资料片段
                             └→ 丢弃          └→ 撤回 → 从后续召回移除
```

## 本机演示

已有本机 Ollama 服务且已下载 `bge-m3:latest` 时，用同一配置启动控制面和 Worker。

```sh
TINY_MEMORY_EMBED_MODEL=bge-m3:latest npm run lab
```

`TINY_MEMORY_OLLAMA_URL` 默认是 `http://127.0.0.1:11434`。容器部署可将它设为受信的 Ollama 地址。服务端向这个地址发送用于检索的查询和已确认资料。省略模型配置时，生命周期和关键词检索照常工作。已确认条目如需补建或切换向量，在「长期记忆」点击「补建向量」，每次处理最多 8 条。

1. 用离线脚本运行一次 `sum.js` 修复。结束后打开 `#memory`，查阅候选对应的 Run 和 Trace Span。
2. 用 `相消` 检索，确认候选尚未出现。确认收录负数加正数得零的回归用例，再检索 `相消`。
3. 配置了嵌入模型时，用 `异号整数相加结果为零` 试一次无词面重合的查询。观察预览中的模式、关键词命中数和余弦相似度。
4. 提交一个能召回该条的 Run 后撤回条目。再次检索并提交一个新 Run，核对撤回的来源已消失。先前 Run 的资料片段可在历史记录中核对。

## 生命周期与权限

`captureMemory(db, runId): Promise<void>` 在 Run 终态发布后调用。它只读该 Run 当前完成 epoch 的可信数据库记录，从通过的独立复核或结果为布尔真的 `check_js` Trace 中抽取 `sum.js` 数字相等断言。候选写入至多 4 条，SQL 事务内完成，全程没有模型调用和对象存储 I/O。失败、等待、已撤销的 Run，以及独立复核失败的 Run 不产生候选。自由文本、原始工具输出、模型总结和工具审批内容不入库。缺少可识别证据时跳过，由人员通过资料草稿补充经验。

断言规范化后由唯一键合并，后续 Run 可追加来源。确认和撤回均使用条目 ID、预期 revision 与当前状态进行条件更新。撤回保留文本与来源形成不可复活的记录，并在同一更新中清空向量。再次捕获同样的断言只追加来源。现有资料审批接口只管理普通人工草稿，Run 候选必须通过带 revision 的接口确认。

在已确认的条目上点「更正」可以提交新草稿。审批时锁定旧版本并同事务切换，两份竞争的更正只能有一份胜出。撤回从后续召回的数据库读取开始生效。一次在撤回前已经读到来源的召回，以及已冻结该来源的 Run，仍可能持有片段。恢复、重试和待审批 Run 继续使用原输入。工具审批仍由原 Run 的待处理调用 ID 和精确编辑内容校验，记忆确认从不授予工具权限。撤回也不会删除历史 Run、Trace 或备份。会话 Undo 管理会话版本，记忆撤回管理资料的生效状态。

## 存储与召回

- **持久化**使用已有的 `tiny_knowledge_docs`，新增状态字段及 `tiny_memory_evidence` 溯源表，由 `initKnowledge()` 幂等迁移。Ollama 返回的向量校验维度、有限值及非零范数，再以 `real[]` 写入数据库。文本索引允许按嵌入模型的输入窗口截断，查询超窗时降级到关键词。嵌入空间按后端地址和模型名区分，查询再检查维度。更换同名模型权重时使用新标签并补建向量，维度相同的模型也可能有不同的向量空间。嵌入 API 采用三秒超时。[Ollama Embed API](https://docs.ollama.com/api/embed)
- **精确余弦**默认用 PG/PGlite 的数组计算。在数据库可见的 schema 中已启用 `vector` 扩展时，自动使用 pgvector `<=>` 运算符。两条路径读取同一份持久向量，均全量计算已确认且与查询空间匹配的行。本地默认 PGlite 无需加载额外扩展。扩展版 PGlite 需要初始化时加载插件并执行 `CREATE EXTENSION vector`，已有 PostgreSQL 安装可由数据库管理员启用扩展。[pgvector 精确搜索及混合检索](https://github.com/pgvector/pgvector#querying) · [PGlite 扩展](https://pglite.dev/extensions/#pgvector)
- **排序**使用 NFKC、小写和 `Intl.Segmenter` 统计唯一的中英文查询词，再独立按向量余弦排序。重复正文在排序前合并来源。向量候选须达到 0.45，两路各取前 20 条，RRF 按 `1 / (60 + rank)` 累加。阈值是演示参数，改变模型或语料时应重新衡量无答案误召回。向量服务不可用、无向量或维度不匹配时保留关键词排序，并在预览标出对应原因。[pgvector 混合检索](https://github.com/pgvector/pgvector#hybrid-search)
- **片段预算**最多 3 条，每条正文最多 600 个 UTF-16 码元。长正文围绕首次词面命中截取，纯向量命中从正文开头截取。`[{id,title,text}]` 的 JSON 上限为 3600 UTF-8 字节及 1100 个 o200k_base 估算 Token。全局输入预算由模型适配层在序列化消息和工具定义后计算。

## 接入

沿用 `retrieve(db, task)` 的资料输出 `{ id, title, text, score }[]`。调用方将 `id`、`title`、`text` 随 Run 冻结即可，无需在提示中增加分数、审批数据或证据详情。已确认资料仍以引用数据处理。`retrieveMemory(db, query)` 额外返回命中明细、溯源及检索模式，供控制台预览。

| 接口 | 请求和用途 |
| --- | --- |
| `GET /library/memory` | 最近 100 条，待确认优先，含 revision 和 Run/Span 来源 |
| `POST /library/memory/approve` | `{ id, revision }`，确认候选，尝试建立向量 |
| `POST /library/memory/revoke` | `{ id, revision }`，撤回已确认条目或丢弃候选 |
| `POST /library/memory/search` | `{ query }`，返回模式、降级原因、预算和候选分数 |
| `POST /library/memory/index` | `{}`，补建一批已确认资料的向量 |

控制台沿用本机同源 Studio 的信任边界。一套数据库服务一个项目。`web/scripts/memory.js` 导出 `memoryPanel(view, api)`；其中 `api(path, body?)` 按现有控制台约定执行 GET 或 POST。旧知识库的人工资料预览继续使用 `/library/retrieve` 的关键词分数。

## 专项验证

```sh
node --test test/knowledge.test.ts test/long-memory.test.ts
```

测试使用本地 Ollama 协议桩、普通 PGlite、实际加载 pgvector 的 PGlite。用例覆盖终态及证据筛选、重复捕获、并发审批、旧入口权限、撤回与旧 Run 冻结输入、向量召回、维度隔离、关键词降级及长文预算。模型质量评估可固定带标签的小语料，对比两种检索的 Recall@3 与无答案误召回率，同时记录撤回后泄漏数、输入大小和检索耗时。
