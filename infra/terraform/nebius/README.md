# TwinCut Nebius Terraform Stack

- **Scope**: Provisions a private CPU-only management host (`4vcpu-16gb`) and an isolated single-node Virtax KVM worker candidate (`8vcpu-32gb`, `120 GiB NETWORK_SSD`, no public IP). No GPU is used.
- **State**: Keep `.tfstate` private with encrypted remote state & locking (never commit `*.tfstate`).
- **External Reboot-Proof Cleanup**: Disposable worker resources (`role=ephemeral-virtax-worker`, `expires_at`) are enforced externally via `make cloud-inventory` (dry-run) and `make cloud-reap` (`scripts/nebius-reap.ts` -> `scripts/nebius_cloud_inventory.py`), which delete expired VMs before disks directly via Nebius APIs and survive OS reboots or hangs.
- **Verification before apply**:
  1. Confirm `worker_platform`/`worker_preset` supports nested KVM in the target region (`scripts/host-preflight.sh` must pass `KVM_CREATE_VM`).
  2. Run `terraform fmt -check`, `terraform validate`, and inspect `terraform plan` cost & replacement summary before `apply`.
