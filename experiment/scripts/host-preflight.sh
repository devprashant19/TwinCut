#!/usr/bin/env sh
set -eu

echo "=== TwinCut Linux KVM & Virtax Preflight ==="
ARCH="$(uname -m)"
KERNEL="$(uname -r)"
echo "arch=$ARCH"
echo "kernel=$KERNEL"
ldd --version | head -n 1 || true

if [ ! -e /dev/kvm ]; then
  echo "FAIL: /dev/kvm does not exist"
  exit 3
fi
ls -l /dev/kvm

python3 - <<'PY'
import fcntl, os, sys
KVM_CREATE_VM = 0xAE01
try:
    fd = os.open("/dev/kvm", os.O_RDWR)
except OSError as exc:
    print(f"FAIL: cannot open /dev/kvm: {exc}", file=sys.stderr)
    sys.exit(3)
try:
    vm_fd = fcntl.ioctl(fd, KVM_CREATE_VM, 0)
    os.close(vm_fd)
    print("PASS: KVM_CREATE_VM ioctl succeeded")
except OSError as exc:
    print(f"FAIL: KVM_CREATE_VM ioctl failed: {exc}", file=sys.stderr)
    sys.exit(3)
finally:
    os.close(fd)
PY

free -h
df -h
ip -br -4 addr
systemctl --version | head -n 1 || true
if sudo -n true 2>/dev/null; then
  echo "sudo_nopasswd=yes"
else
  echo "sudo_nopasswd=no"
fi
