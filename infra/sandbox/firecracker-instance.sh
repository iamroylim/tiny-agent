#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

[ "$#" -eq 2 ] || exit 64
printf '%s\n' "$2" | grep -Eq '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' || exit 64
[ "${#2}" -eq 36 ] || exit 64

base=/srv/tinyfc
assets=/opt/tiny-agent-firecracker
instance="$base/firecracker/$2"
root="$instance/root"
account=tiny-firecracker
case "$1" in
  prepare)
    mkdir -m 0710 "$instance"
    chgrp "$account" "$instance"
    mkdir -m 0700 "$root"
    # The assets directory and jail base are root-owned. Each VM gets its own read-only drive inode.
    install -m 0444 "$assets/vmlinux" "$assets/firecracker.json" "$root/"
    cp --reflink=auto --sparse=always "$assets/rootfs.ext4" "$root/rootfs.ext4"
    chmod 0444 "$root/rootfs.ext4"
    ;;
  launch)
    exec "$assets/jailer" --id "$2" --exec-file "$assets/firecracker" \
      --chroot-base-dir "$base" --uid "$(id -u "$account")" --gid "$(id -g "$account")" \
      --cgroup-version 2 --parent-cgroup "tiny-agent-unused-$2" --resource-limit no-file=128 \
      -- --no-api --config-file /firecracker.json
    ;;
  ready)
    # The jailer resets its root to 0700. Give the worker group traversal but no write access.
    until [ -S "$root/v.sock" ]; do sleep 0.05; done
    chmod 0710 "$root"
    ;;
  clean) rm -rf -- "$instance" ;;
  *) exit 64 ;;
esac
