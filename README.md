# TwinCut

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
- **Virtax SDK**: `virtax@0.1.25` (verified over gRPC against `virtax/testing` `control()`)
- **Terraform**: `nebius/nebius ~> 0.6.8` (`v0.6.103` validated)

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

## Live Nebius & Virtax Execution

```sh
make doctor MODE=live
make smoke MODE=live
make matrix MODE=live
make reconcile RUN_ID=<uuid>
```

## Limitations & Current Status

- **Local Mode (`PASS`)**: All 24 matrix cells, shuffled order invariance, UCI `retail-v1` replay, Python SQLite guests, PostgreSQL relational journal/fencing, Fastify RBAC/SSE API, Next.js dashboard, and cleanup reconciliation pass locally.
- **Live KVM / Nebius Deployment (`BLOCKED` in workstation environment)**: Real memory-bearing microVM forks require an authorized Linux (`kernel >= 6.17`, `/dev/kvm`) Virtax worker and `VIRTAX_API`/`VIRTAX_API_KEY`. Local simulations are explicitly labeled `mode: "local"` / `simulated: true` and are rejected by live mode.

## Documentation

- [Host & Virtax Preflight](docs/host.md)
- [Deployment & Rollback](docs/deploy.md)
- [Threat Model](docs/threat-model.md)
- [Incident Response Runbook](docs/runbooks/incident-response.md)
- [UCI Retail Attribution & Filtering](docs/retail-data.md)
- [170s Demo Guide](docs/demo.md)

## License

Apache License 2.0 — see [LICENSE](LICENSE) and [THIRD_PARTY_NOTICES](THIRD_PARTY_NOTICES).
