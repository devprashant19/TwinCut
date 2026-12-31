# The restore experiment

What goes wrong when machines that talk to each other are restored from points of different moments. This was the first part of TwinCut, and it is the reason for the gate that the [README](../../README.md) describes.

**Crash-consistent point-in-time recovery rehearsal for distributed transactions using Virtax memory-bearing microVM forks.**

Two green VM health checks can hide a duplicate booking (`P2`) or a missing confirmed order (`A0`) whenever independent disk and memory checkpoints are mixed across nodes. TwinCut captures five quiescent source checkpoints (`P`, `A`, `R0`, `R1`, `R2`), restores isolated sibling pairs on private deny-all-egress networks, and evaluates four recovery policies (`fresh`, `stable`, `guard`, `witness`) against an independent safety classifier.

## How Virtax Powers TwinCut

```mermaid
flowchart LR
  Op["Operator / CLI / Web UI"] -->|OIDC + Idempotency-Key| GW["TLS Gateway (Caddy)"]
  GW --> API["Fastify Control API"]
  API --> PG[("PostgreSQL Journal")]
  Runner["Single-Writer Runner"] -->|Lease + Generation| PG
  Runner -->|gRPC + VIRTAX_API_KEY| VX["Virtax Control Plane"]
  VX -->|"Memory + Disk Points (P,A,R0,R1,R2)"| S["Sender MicroVM"]
  VX -->|"Isolated Trial Net (egress=false)"| R["Receiver MicroVM (SQLite)"]
  S <-->|"Private HTTP + Nonce Bind"| R
```

- **Quiescent 5-point capture**: `P` (pending sender with volatile key `k`), `R0` (empty SQLite), `R1` (committed row + live dedupe cache after dropped reply), `A` (sender confirmed receipt), `R2` (durable row with cache evicted).
- **Isolated sibling trials**: Every cell restores fresh siblings from copied disks onto a dedicated private network (`egress: false`), binds peer identity via nonce verification, persists raw `before`/`after` probes first, and classifies second.
- **Workloads**:
  - `booking-v1`: Synthetic seat reservation (`O17` / `B7`), 24-cell matrix (`16 PASS, 3 DUP, 2 MISSING, 3 BLOCK`).
  - `retail-v1`: Deterministic replay of 5 pseudonymous lines (`L-0001`–`L-0005`) from Chen, D. (2015), *Online Retail*, UCI Machine Learning Repository (`DOI 10.24432/C5BW33`, CC BY 4.0).

## Tested Toolchain

- **Node.js**: `v22.15.1` (`pnpm 10.20.0`, TypeScript strict mode)
- **Python**: `3.12.10` (`sqlite3` WAL mode, stdlib HTTP & control sockets)
- **Virtax**: the live trials below ran on `v0.1.25`; the code now uses the `0.1.29` SDK (gRPC SDK + live `virtax-host-dkms` ABI 2 on Ubuntu 24.04 / Linux `7.0.0-1021-aws`)
- **Terraform**: `nebius/nebius ~> 0.6.8` (`v0.6.103`) and `hashicorp/aws ~> 6.33` (`v6.75.0`)

## Quick Local Reproduction

```sh
# 1. Install dependencies & verify environment
pnpm install --frozen-lockfile
pnpm exec tsx scripts/doctor.ts --mode local

# 2. Run full local test suite (lint, typecheck, Vitest, Python SQLite guests, build)
pnpm run test:local && pnpm run build

# 3. Execute the 4-cell smoke rehearsal (P2 stable DUP, P2 guard PASS, A0 guard BLOCK, A1 stable PASS)
pnpm exec tsx apps/cli/src/main.ts smoke --mode local

# 4. Verify zero leaked resources
pnpm exec tsx apps/cli/src/main.ts inventory --mode local
```

Or via GNU Make (`make` / `mingw32-make`):

```sh
make bootstrap
make doctor MODE=local
make test-local build
make smoke MODE=local
make inventory MODE=local
```

## Live Hybrid Nebius + AWS Execution

```sh
make doctor MODE=live
make smoke MODE=live
make matrix MODE=live
make reconcile RUN_ID=<uuid>
```

## Verification & Scope Status

- **Local Mode (`PASS`)**: All 24 matrix cells, shuffled order invariance, UCI `retail-v1` replay, Python SQLite guests, PostgreSQL relational journal/fencing, Fastify RBAC/SSE API, Next.js dashboard, and cleanup reconciliation pass locally.
- **Live Hybrid Deployment (`PASS`)**: Verified end-to-end across a Nebius `eu-west1` management VM (`cpu-d3` `4vcpu-16gb`, Caddy TLS + Next.js + Fastify + PostgreSQL 16 + `serve-runner`) peered over an encrypted WireGuard tunnel (`10.99.0.1/24` <-> `10.99.0.2/24`) to an AWS `us-east-1` nested-KVM worker (`m8i-flex.2xlarge`, `virtax v0.1.25` bound strictly to `wg0`). All 72 scheduled live trials (`smoke`, `24` normal, `24` shuffled, `10` paired, `10` UCI `retail-v1`), cold-boot negative control, RBAC/SSE/cancel/backup-restore/restart drills, and post-evaluation cloud teardown (`0` remaining TwinCut resources) passed.
- **Pure-Nebius Nested KVM Limitation**: Standard Nebius `cpu-d3` hypervisors in `eu-west1` do not expose nested AMD SVM (`/dev/kvm` absent), so pure-Nebius worker placement remains blocked until provider nested virtualization is enabled; `enable_worker = false` in [infra/terraform/nebius](../../infra/terraform/nebius/variables.tf) pairs Nebius management with [infra/terraform/aws-worker](../../infra/terraform/aws-worker/main.tf).

## Documentation

- [Host & Virtax Preflight](host.md)
- [Deployment & Rollback](deploy.md)
- [Threat Model](threat-model.md)
- [Incident Response Runbook](runbooks/incident-response.md)
- [UCI Retail Attribution & Filtering](retail-data.md)
- [170s Demo Guide](demo.md)

## License

Apache License 2.0 — see [LICENSE](../../LICENSE) and [THIRD_PARTY_NOTICES](../../THIRD_PARTY_NOTICES).
