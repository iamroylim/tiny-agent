#!/usr/bin/python3 -I
"""Single-use Firecracker guest init. The host destroys the VM after a reply."""

import base64
import ctypes
import json
import os
import resource
import selectors
import signal
import socket
import stat
import subprocess
import time

FRAME_LIMIT = 256 * 1024
SOURCE_LIMIT = 16 * 1024
OUTPUT_LIMIT = 16 * 1024
UID = 65534
WORK = "/work"
FILE = WORK + "/sum.js"
LIBC = ctypes.CDLL(None, use_errno=True)


def mount_tmpfs(path, options):
    subprocess.run(["/bin/mount", "-n", "-t", "tmpfs", "-o", options, "tmpfs", path], check=True)


def prepare():
    mount_tmpfs(WORK, "size=8m,nr_inodes=512,mode=0700,nodev,nosuid")
    os.chown(WORK, UID, UID)


def restrict():
    # PR_SET_NO_NEW_PRIVS keeps setuid binaries and file capabilities from elevating the shell.
    if LIBC.prctl(38, 1, 0, 0, 0) != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))
    for kind, value in [
        (resource.RLIMIT_CORE, 0),
        (resource.RLIMIT_CPU, 4),
        (resource.RLIMIT_FSIZE, 256 * 1024),
        (resource.RLIMIT_NOFILE, 64),
        (resource.RLIMIT_NPROC, 32),
    ]:
        resource.setrlimit(kind, (value, value))


def text(value, limit):
    return isinstance(value, str) and "\0" not in value and len(value.encode("utf-8")) <= limit


def read_source():
    fd = os.open(FILE, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as source:
        info = os.fstat(source.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_size > SOURCE_LIMIT:
            raise ValueError("invalid source file")
        result = source.read(SOURCE_LIMIT + 1).decode("utf-8")
        if not text(result, SOURCE_LIMIT):
            raise ValueError("invalid source")
        return result


def run_command(command):
    end = time.monotonic() + 5
    with subprocess.Popen(
        ["/bin/sh", "-c", command], cwd=WORK, env={"PATH": "/usr/bin:/bin", "HOME": WORK, "TMPDIR": WORK, "LC_ALL": "C"},
        user=UID, group=UID, extra_groups=[], umask=0o077, preexec_fn=restrict,
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
    ) as child:
        output = {"stdout": bytearray(), "stderr": bytearray()}
        try:
            with selectors.DefaultSelector() as reads:
                reads.register(child.stdout, selectors.EVENT_READ, "stdout")
                reads.register(child.stderr, selectors.EVENT_READ, "stderr")
                while reads.get_map():
                    remaining = end - time.monotonic()
                    if remaining <= 0:
                        raise TimeoutError()
                    for key, _ in reads.select(remaining):
                        data = os.read(key.fd, 4096)
                        if not data:
                            reads.unregister(key.fd)
                            continue
                        output[key.data].extend(data)
                        if len(output[key.data]) > OUTPUT_LIMIT:
                            raise OverflowError()
            code = child.wait(timeout=max(0, end - time.monotonic()))
        finally:
            # Running as PID 1 in the single-use VM, include descendants that changed process groups.
            try:
                os.kill(-1, signal.SIGKILL)
            except ProcessLookupError:
                pass
            child.wait()
            while True:
                try:
                    os.waitpid(-1, 0)
                except ChildProcessError:
                    break
    return {
        "exitCode": code if code >= 0 else 128 - code,
        **{key: base64.b64encode(value).decode("ascii") for key, value in output.items()},
    }


def handle(connection):
    connection.settimeout(10)
    with connection.makefile("rb") as stream:
        line = stream.readline(FRAME_LIMIT + 1)
    if len(line) > FRAME_LIMIT or not line.endswith(b"\n"):
        return
    request = json.loads(line.decode("utf-8"))
    if not isinstance(request, dict) or request.get("version") != 1 or not text(request.get("id"), 36):
        return
    reply = {"version": 1, "id": request["id"]}
    source = request.get("source")
    command = request.get("command")
    try:
        if not text(source, SOURCE_LIMIT) or not text(command, 8 * 1024) or not command.strip():
            raise ValueError("invalid request")
        with open(FILE, "x", encoding="utf-8") as initial:
            os.fchmod(initial.fileno(), 0o600)
            os.fchown(initial.fileno(), UID, UID)
            initial.write(source)
        result = run_command(command)
        result["source"] = read_source() if result["exitCode"] == 0 else source
        reply.update(result)
    except (TimeoutError, subprocess.TimeoutExpired):
        reply["error"] = "timeout"
    except OverflowError:
        reply["error"] = "output"
    except (OSError, ValueError, subprocess.SubprocessError):
        reply["error"] = "workspace"
    connection.sendall(json.dumps(reply, ensure_ascii=False).encode("utf-8") + b"\n")


if __name__ == "__main__":
    if os.getpid() != 1 or os.getuid() != 0:
        raise SystemExit("Run the guest agent as the microVM init process.")
    prepare()
    with socket.socket(socket.AF_VSOCK, socket.SOCK_STREAM) as listener:
        listener.bind((socket.VMADDR_CID_ANY, 5000))
        listener.listen(1)
        connection, _ = listener.accept()
        listener.close()
        with connection:
            handle(connection)
    # Exiting namespace init would panic the guest. Keep the channel closed until host cleanup.
    while True:
        time.sleep(60)
