# Host & Virtax Readiness Guide

TwinCut live microVM trials run on an authorized dedicated Linux worker with functional KVM (`/dev/kvm`), `virtax`, and matching SDK/CLI/cluster versions.

## Supported Host Requirements

- **Architecture**: `x86_64` or `arm64` Linux
- **Kernel**: `6.17` or later with matching kernel headers
- **C library**: `glibc >= 2.34`
- **Virtualization**: `/dev/kvm` accessible to the runtime identity AND a successful `KVM_CREATE_VM` ioctl probe (CPU flags alone are insufficient)
- **Capacity budget (lab baseline)**: 8 vCPUs, 16–32 GiB RAM, 100+ GiB free SSD (a fork uses up to 2× guest memory plus the original, host overhead, and file-pool reserves)
- **Control plane**: `systemd`, `sudo -n true` for installer provisioning, private endpoint (commonly TCP `7400`) reachable only from the management host

## Preflight Script (Non-Destructive)

Run on the target Linux host before provisioning:

```sh
sh experiment/scripts/host-preflight.sh
```

## Single-Node Virtax Install Sequence (Private Working Directory)

Keep `cluster.toml` and `.virtax-state/` outside Git and container build contexts:

```sh
mkdir -p ~/.twincut-virtax && cd ~/.twincut-virtax
./virtax-install init --example single-node
# Edit cluster.toml using experiment/infra/virtax/cluster.example.toml as a template
./virtax-install up cluster.toml --dry-run
./virtax-install up cluster.toml
vx version
```

## Mandatory Live Baseline Verification

Before running any matrix trials:
1. Boot a single owned guest holding a volatile RAM marker.
2. Capture a memory-bearing point while gated and wait for readiness.
3. Copy its disks (`client.disk.copy`), restore a sibling (`client.image.point` + `client.machine.create`), and verify the RAM marker matches via `exec`.
4. Cold-boot a separate sibling from a disk copy without the memory point; verify the guest service starts healthy AND generates a **different** RAM marker.
5. Dispose all test machines, copied disks, points, and networks and verify inventory returns to baseline with any unrelated sentinel untouched.
