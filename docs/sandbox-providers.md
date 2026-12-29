# 可选 shell 沙箱

Worker 默认沿用 QuickJS。配置 `TINY_SANDBOX_PROVIDER=seatbelt` 或 `TINY_SANDBOX_PROVIDER=firecracker` 后，Worker 可以在逐次批准命令后调用 [shell provider](../src/sandbox/index.ts)。其他配置值、预检失败和启动失败都会关闭这条执行路径。

`shellAvailable()` 检查显式配置和本机前置条件。执行契约为 `runShell({ command, source, sessionId, runId, epoch, callId, signal })`。输入命令上限为 8 KiB，输入及输出的 `sum.js` 上限为 16 KiB，stdout 和 stderr 各最多捕获 16 KiB 原始字节并解码为 UTF‑8。命令退出码为 0 时返回候选源码。非零退出返回原始源码。取消、超时、超量输出、非法候选文件和基础设施故障会拒绝 Promise。Worker 继续用原有的租约和会话版本检查提交结果。

## macOS Seatbelt

以普通用户运行，系统需要提供 `/usr/bin/sandbox-exec`。本机自带的 `man sandbox-exec` 记录了该接口与弃用状态。启动探针实际加载配置并执行 Bash。配置只允许临时目录内写入，禁止网络、分叉和未列出的可执行文件。允许 Bash 内建命令、重定向和最终一次 `exec` 调用指定系统工具。管道、后台任务、命令替换及需要分叉的外部命令会失败。示例命令为 `read -r line < sum.js; printf '%s\n' "$line"` 和 `exec /bin/cat sum.js`。

调用有五秒墙钟超时，并限制 CPU 时间、单文件大小、文件描述符数和输出。Seatbelt 与宿主共用内核，面向本机开发使用。其规则会在 macOS 升级后重新由探针和专属测试验证。

## Linux Firecracker

### 准备宿主与镜像

1. 使用 Linux KVM 宿主和 cgroup v2 下的 systemd。准备同一受支持版本、同一架构的静态 musl `firecracker` 和 `jailer`。用官方发布校验和校验下载。从同版的 Firecracker 内核配置或发布制品准备未压缩客体内核，确保 virtio-mmio、virtio-blk、vsock、virtio-vsock、ext4、tmpfs 均内建。x86_64 使用 `vmlinux`，aarch64 使用未压缩的 `Image` 并在下方安装为 `vmlinux`。安装到本机前请核对新版本的配置字段。 [入门与内核制品](https://github.com/firecracker-microvm/firecracker/blob/main/docs/getting-started.md) · [Jailer](https://github.com/firecracker-microvm/firecracker/blob/main/docs/jailer.md) · [生产宿主配置](https://github.com/firecracker-microvm/firecracker/blob/main/docs/prod-host-setup.md)
2. 创建专用服务账号和同名组 `tiny-firecracker`。Worker 需要独立的非 root 账号，并加入 `tiny-firecracker` 组以连接 Unix socket。用已清理、同架构、没有宿主挂载和秘密的 Linux 根目录制作客体文件系统。目录需包含 `/usr/bin/python3`（含 `ctypes` 和 AF_VSOCK）、`/bin/sh`、`/bin/mount`，集成测试还需要 `cat`、`id` 和 `sleep`。例如可用精简 Debian 目录和 Python 3、util-linux、coreutils。以下命令在准备镜像的 Linux 主机上运行，需要 GNU coreutils 和 e2fsprogs。

   ```sh
   sudo sh infra/sandbox/build-rootfs.sh /path/to/guest-root-tree /path/to/rootfs.ext4
   ```

3. 在执行宿主上安装固定路径的文件。所有服务脚本、单元、资产以及 jail 上级目录由 root 管理。确保 `/srv/tinyfc` 所在的本地文件系统允许执行和设备节点，并为每次执行的临时镜像留出空间。能够 reflink 时会复用只读镜像数据块。

   ```sh
   sudo install -d -m 0755 /opt/tiny-agent-firecracker /usr/local/libexec
   sudo install -m 0755 /path/to/firecracker /path/to/jailer /opt/tiny-agent-firecracker/
   sudo install -m 0444 /path/to/uncompressed-kernel /opt/tiny-agent-firecracker/vmlinux
   sudo install -m 0444 /path/to/rootfs.ext4 infra/sandbox/firecracker.json /opt/tiny-agent-firecracker/
   sudo install -m 0755 infra/sandbox/firecracker-control.sh /usr/local/libexec/tiny-agent-firecracker-control
   sudo install -m 0755 infra/sandbox/firecracker-instance.sh /usr/local/libexec/tiny-agent-firecracker-instance
   sudo install -m 0644 infra/sandbox/tiny-agent-firecracker@.service /etc/systemd/system/
   sudo install -m 0644 infra/sandbox/tiny-agent-firecracker.tmpfiles.conf /etc/tmpfiles.d/tiny-agent-firecracker.conf
   sudo systemd-tmpfiles --create /etc/tmpfiles.d/tiny-agent-firecracker.conf
   sudo systemctl daemon-reload
   ```

4. 用 `visudo` 配置 Worker 的无交互授权。将示例中的 `tiny-worker` 换成实际执行账号。控制脚本只接受 `probe` 或带规范 UUID 的启停请求。Worker 重新登录或由服务管理器重启后才能获得新的组身份。

   ```sudoers
   tiny-worker ALL=(root) NOPASSWD:NOSETENV: /usr/local/libexec/tiny-agent-firecracker-control probe, /usr/local/libexec/tiny-agent-firecracker-control start *, /usr/local/libexec/tiny-agent-firecracker-control stop *
   ```

5. 对部署后的 Worker 设置 `TINY_SANDBOX_PROVIDER=firecracker`。Worker 需要运行在该 KVM 主机上并能访问 systemd 和 sudo，项目的常规应用容器无需获得这些访问权限。以下测试由实际 Worker 账号运行，需要独占测试执行宿主，以便检查执行前后的 jail 目录。如果预检成功但无法启动，可用实例 ID 检查 `journalctl -u tiny-agent-firecracker@<id>.service`。

   ```sh
   TINY_SANDBOX_FIRECRACKER_TEST=1 node --test test/sandbox-provider.test.ts
   ```

### 执行与回收

每次调用创建一个独立的 systemd 服务、jail 和微虚拟机。VMM 使用匹配的 jailer 降权，保留默认 seccomp，无管理 API、无虚拟网卡。服务使用独立网络命名空间，并设置每个实例的 CPU、内存、进程数和最长生命周期。客体从只读 ext4 启动，Python init 在可写 tmpfs `/work` 准备源码，随后以 UID/GID 65534 运行 `/bin/sh`。命令环境仅含固定的 PATH、HOME、TMPDIR 和语言设置。

宿主通过 jail 内的 Unix socket 发出 `CONNECT 5000\n`。收到 Firecracker 的 `OK <port>\n` 后，宿主发送一行 UTF‑8 JSON，字段为 `version=1`、`id`、`command`、`source`。客体回传一行 JSON，其中 `stdout` 和 `stderr` 使用 Base64，`exitCode` 和 `source` 是正常结果。错误帧用 `error` 表示，帧上限为 256 KiB。收到握手确认后，同一次调用不会重发命令。 [Firecracker vsock](https://github.com/firecracker-microvm/firecracker/blob/main/docs/vsock.md)

客体命令最多运行五秒，清理子进程后才读取候选文件。宿主在调用结束、取消或超时后请求 systemd 停止整个实例，再由服务移除 jail。启动期间的取消要等已发出的启动请求返回后才能排序发出停止。Worker 异常退出时由 systemd 的 25 秒运行上限回收。硬断电会留下无运行进程的磁盘目录，宿主重启后可在确认对应实例没有运行时删除。 [systemd 服务超时及清理](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)

## NAS/NFS 文件版本

可选的 `TINY_SANDBOX_NAS_ROOT` 指向现有的受信挂载目录。Worker 必须拥有读写权限。多台 Worker 使用同一受信 POSIX 导出及一致的服务账号权限。让服务依赖该挂载，可避免 NFS 失效时写到本地挂载点。该目录只应对运行服务的受信身份开放。

以调用者从权威快照取得的 `source` 为准。带会话时，按会话 ID 哈希和源码 SHA‑256 寻址版本，以原子 rename 发布完整文件。缺失或损坏的副本从传入源码重建。版本目录没有会话头指针，进程也无权访问 NAS。命令仅接收独立副本，其修改作为候选返回，候选只有在后续由 Worker 从权威快照传入时才会出现在版本目录。会话撤销、恢复及旧 epoch 返回时，下一次调用仍使用 Worker 选出的版本。当前工作区仅持久化 `sum.js`，普通临时文件随执行回收。NAS 缓存可从快照重新生成。

## 专属验证

```sh
node --test test/sandbox-provider.test.ts
```

在 Darwin ARM64 上验证了 Seatbelt 真实命令执行、宿主文件隔离、取消、输出限额和并发版本隔离。Firecracker 集成测试默认跳过，需按上文在 Linux/KVM 宿主验证实际启动、往返和清理。
