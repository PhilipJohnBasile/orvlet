#!/bin/sh
# Builds the isolated VM guest kernel and initramfs inside an aarch64 Linux build container.
# Inputs (read-only): /input/linux.tar.xz, /input/orvlet-guest-agent, /recipe/kernel.config
# Output: /output/Image (uncompressed arm64 kernel) and /output/initramfs.cpio.gz
set -eu
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq --no-install-recommends build-essential flex bison bc cpio xz-utils busybox-static kmod >/dev/null
mkdir -p /build && cd /build
tar -xJf /input/linux.tar.xz --strip-components=1
make -s ARCH=arm64 KCONFIG_ALLCONFIG=/recipe/kernel.config allnoconfig
make -s ARCH=arm64 olddefconfig
missing=0
for symbol in $(grep -E '^CONFIG_[A-Z0-9_]+=y$' /recipe/kernel.config | cut -d= -f1); do
  if ! grep -qx "${symbol}=y" .config; then echo "missing ${symbol}" >&2; missing=1; fi
done
[ "$missing" -eq 0 ]
make -s ARCH=arm64 -j"$(nproc)" Image
cp arch/arm64/boot/Image /output/Image
cp .config /output/kernel.config.resolved

root=/build/initramfs
rm -rf "$root"; mkdir -p "$root/bin" "$root/dev" "$root/proc" "$root/tmp" "$root/run" "$root/workspace"
install -m 0755 /input/orvlet-guest-agent "$root/orvlet-guest-agent"
install -m 0755 /bin/busybox "$root/bin/busybox"
for applet in $("$root/bin/busybox" --list); do
  [ "$applet" = busybox ] || ln -s busybox "$root/bin/$applet"
done
(cd "$root" && find . | sort | cpio -o -H newc --owner=0:0 --quiet | gzip -9n) > /output/initramfs.cpio.gz
dpkg-query -W -f='${Package} ${Version}\n' busybox-static > /output/busybox-static.version
