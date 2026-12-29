# Cloud 集成实验

Compose 在同一项目网络中运行 PostgreSQL 17、Redis 7.4、SeaweedFS 4.59、一个 Control 和两个 Worker。PostgreSQL 保存任务、审批、租约和对象指针，SeaweedFS 保存检查点，Redis 提供唤醒、取消提示和实时片段。PostgreSQL 的本地实验容器使用 trust 验证。只有 Control 发布端口，默认是 `127.0.0.1:4317`。离线模型用固定的 `sum.js` 示例运行，无需模型密钥。

```sh
npm run cloud
npm run cloud -- status
npm run cloud -- redis-off
npm run cloud -- redis-on
npm run cloud -- down
```

本机 4317 已被占用时，可以用 `TINY_LAB_PORT=14317 npm run cloud`。选 `0` 可由 Docker 分配端口，再用 `npm run cloud -- status` 查看。S3 密钥由脚本首次生成，保存在 `${XDG_STATE_HOME:-$HOME/.local/state}/tiny-agent/compose/s3-secret`，文件权限为 `0600`。每次命令都复用该文件。保留项目卷时也保留密钥文件。`down` 保留 PostgreSQL 和对象两个命名卷，Redis 每次启动使用空实例。

首次启动时，`objects-ready` 等待 SeaweedFS 的 `tinylab` 桶可写，再通过实际使用的 S3 客户端尝试条件写入。同键的并发写入只能成功一次，随后重复写入必须返回 412。获胜的内容可读，删除后读取得到 404。Control 和 Worker 在该检查通过、PostgreSQL 健康后启动。Redis 可以晚到，也可用上述命令模拟运行中停机。Redis 断线期间，Worker 每秒继续轮询 PostgreSQL，Control 的 SSE 继续读取持久事件。跨进程实时片段在这期间可能丢失。连接恢复并确认订阅后，`/health` 的 `redis` 恢复为 `true`。

## 可重复验收

```sh
npm run cloud:check
```

验收会创建随机命名的独立 Compose 项目和两个临时卷，Control 用 Docker 分配的回环端口。它提交一次离线修复，验证 Worker A 写入审批检查点、Worker B 恢复并完成任务。随后关闭 Redis，验证 PostgreSQL 轮询仍能执行，重新开启时检查三个进程都恢复订阅并发布信号。重建容器时保留卷，并复查任务历史、幂等键、会话版本及 S3 对象内容。每条 Docker 命令和状态等待都有时限。结束时删除该项目的容器、卷与本地构建镜像。

也可以直接对本机隔离服务运行 [cloud-services.test.ts](../test/cloud/cloud-services.test.ts)。设置 `TINY_TEST_REDIS_SERVER` 为 Redis 可执行文件路径即可测试重启，测试会创建自己的 Unix socket。提供 `TINY_TEST_S3_URL`、`TINY_TEST_BUCKET`、`TINY_TEST_S3_ID` 和 `TINY_TEST_S3_SECRET` 可测试本地 S3 桶。S3 测试只接受 `127.0.0.1` 端点，并使用随机探针键。

## 自带服务与阿里云 OSS

分别运行 `npm run control` 和两个 `npm run worker`。默认 `TINY_OBJECTS=s3`。每个进程共享 `TINY_PG_URL`、`TINY_S3_URL`、`TINY_BUCKET`、`TINY_S3_ID`、`TINY_S3_SECRET`，Redis 通过可选的 `TINY_REDIS_URL` 接入。提前创建专用桶。现有 S3 客户端以 path-style、`us-east-1` 进行 SigV4 签名，并使用 `If-None-Match: *` 保证快照对象只创建一次。快照需要对 `state/*` 的读、写、删权限。Compose 的启动探针还需要对 `_tiny-check/*` 的相同权限。

### 原生阿里云 OSS

[OSS 适配器](../src/infra/oss.ts)走阿里云 SDK 的 HTTPS 与 V4 签名。选择 `TINY_OBJECTS=oss` 后，所有进程共享 `TINY_BUCKET`、`TINY_OSS_REGION`（例如 `oss-cn-hangzhou`）、`TINY_OSS_ID`、`TINY_OSS_SECRET` 与可选的 `TINY_OSS_STS_TOKEN`。不需要 S3 凭据。使用环境注入，避免将凭据放入仓库或命令历史。短期凭据过期前要由部署方轮换。

启动时必须能读取 Bucket Versioning，并确认该桶从未开启过版本控制。开启或暂停版本控制都会影响禁止覆盖的语义。写入使用 `x-oss-forbid-overwrite: true`，遇到同名对象的 409 不会改用覆盖写入。请为 `state/*` 授予必要的读写删除权限并保持桶版本配置不变。[OSS PutObject 文档](https://www.alibabacloud.com/help/en/oss/developer-reference/putobject)

[适配器契约测试](../test/cloud/oss.test.ts)检查了两类不支持的桶状态、冲突后保留原内容以及删除。该测试使用替身，不验证线上鉴权、区域或真实并发。`npm run cloud:check` 覆盖 Compose 中的 S3 兼容后端。真实 OSS 需要在获授权的专用测试桶上单独验收。
