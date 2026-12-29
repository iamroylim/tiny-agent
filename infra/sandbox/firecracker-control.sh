#!/bin/sh
set -eu
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

if [ "$#" -eq 1 ] && [ "$1" = probe ]; then
  assets=/opt/tiny-agent-firecracker
  [ -c /dev/kvm ] && [ -x "$assets/firecracker" ] && [ -x "$assets/jailer" ] &&
    [ -s "$assets/vmlinux" ] && [ -s "$assets/rootfs.ext4" ] && [ -r "$assets/firecracker.json" ] &&
    [ -d /srv/tinyfc/firecracker ] &&
    [ "$(timeout --kill-after=0.2s 1s systemctl show -p LoadState --value tiny-agent-firecracker@probe.service)" = loaded ]
  exit $?
fi

[ "$#" -eq 2 ] || exit 64
printf '%s\n' "$2" | grep -Eq '^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$' || exit 64
[ "${#2}" -eq 36 ] || exit 64
unit="tiny-agent-firecracker@$2.service"
instance="/srv/tinyfc/firecracker/$2"
case "$1" in
  start) exec timeout --kill-after=1s 10s systemctl start "$unit" ;;
  stop)
    if ! timeout --kill-after=1s 9s systemctl stop "$unit" && [ -e "$instance" ]; then exit 1; fi
    [ ! -e "$instance" ]
    ;;
  *) exit 64 ;;
esac
