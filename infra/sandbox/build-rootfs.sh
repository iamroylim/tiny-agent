#!/bin/sh
set -eu

if [ "$#" -ne 2 ] || [ "$(uname -s)" != Linux ] || [ "$(id -u)" -ne 0 ]; then
  printf '%s\n' "Usage (on Linux, as root): $0 /path/to/trusted-root-tree /path/to/new-rootfs.ext4" >&2
  exit 64
fi
tree=$(realpath "$1")
output=$(realpath -m "$2")
here=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
[ "$tree" != / ] && [ -d "$tree" ] && [ ! -e "$output" ]
case "$output" in "$tree"/*) exit 64 ;; esac
stage=$(mktemp -d)
trap 'rm -rf -- "$stage"' EXIT
image=$(mktemp "$(dirname "$output")/.tiny-rootfs.XXXXXX")
trap 'rm -rf -- "$stage"; rm -f -- "$image"' EXIT
trap 'exit 1' HUP INT TERM
cp -a -- "$tree/." "$stage/"
rm -rf -- "$stage/dev"
install -d -m 0755 "$stage/dev" "$stage/work" "$stage/proc"
mknod -m 0600 "$stage/dev/console" c 5 1
mknod -m 0666 "$stage/dev/null" c 1 3
mknod -m 0666 "$stage/dev/zero" c 1 5
mknod -m 0666 "$stage/dev/urandom" c 1 9
install -m 0755 "$here/guest.py" "$stage/tiny-guest"
mkfs.ext4 -q -F -d "$stage" -E lazy_itable_init=0,lazy_journal_init=0 "$image" "${TINY_ROOTFS_MIB:-512}M"
chmod 0444 "$image"
ln -T -- "$image" "$output"
