# Architecture of the restore experiment

This page is about the [first part](../README.md) of the project. The gate and the keeper are described in [How it works](../../docs/how-it-works.md).

## Component Boundaries
- **`experiment/packages/contracts`**: Versioned Zod schemas (`v1`), startup mode validation (`local` vs `live`), and role boundary enforcement (no network/DB imports).
- **`experiment/packages/domain`**: Pure independent safety classifier (`classifyTrial`), 24-cell matrix & seeded shuffle, deterministic UCI `retail-v1` selector, and offline artifact verifier.
- **`experiment/packages/db`**: PostgreSQL 16 schema, idempotent migrations, workspace-scoped queries, idempotency-key conflict detection, single-writer lease fencing (`generation`), operation intent journal, and event projection.
- **`experiment/packages/virtax`**: Isolated adapter for the Virtax SDK (`RealVirtaxProvider`, `FakeVirtaxProvider`, `diffInventory`) enforcing `egress: false` and failing closed if a fake provider is selected in `live` mode.
- **`experiment/guests/booking`**: Python 3.12 sender and receiver processes using `sqlite3` WAL transactions, HTTP peer transport, local control socket helper, and pinned `Containerfile`.
- **`experiment/apps/runner`**: 5-point quiescent capture, isolated sibling restoration, matrix & retail replay, and dependency-ordered crash-safe cleanup/reconciliation.
- **`experiment/apps/api`**: Fastify REST + SSE control plane with RBAC (`viewer`, `operator`, `administrator`), rate limits, maintenance switch, Prometheus `/metrics`, and OpenAPI 3.1.
- **`apps/web`**: Next.js operator dashboard with 5-point timeline, 6×4 matrix, side-by-side `P2 stable` vs `P2 guard` comparison, and accessible inspection drawer.

## Infrastructure Topology & Private Control Link
- **Preferred (Pure Nebius)**: Nebius management host (`gateway`, `web`, `api`, `runner`, `db`, Nebius S3 Object Storage) + dedicated Nebius KVM worker (`ubuntu24.04-driverless` + kernel `>= 6.17` when Nebius enables nested virtualization `svm`/`vmx`).
- **Hybrid Nebius + AWS Worker (Active Fallback)**: Nebius hosts the management stack (`twincut-management`, Caddy TLS `gateway`, `web`, `api`, `runner`, PostgreSQL 16, S3); AWS EC2 (`experiment/infra/terraform/aws-worker`, e.g. `m8i-flex.2xlarge` or `m8i.2xlarge` with `cpu_options.nested_virtualization = "enabled"`, `120 GiB` encrypted `gp3`) hosts ONLY the Virtax KVM worker. The runner connects strictly over a WireGuard (`wg0`, UDP `51820` restricted to the management host `/32`, `10.99.0.1 <-> 10.99.0.2:7400`) + `VIRTAX_API_KEY`/TLS boundary; Virtax control ports are never exposed publicly.
- **Secondary Fallback (GCP)**: GCP Compute Engine (`n2-standard-8`, `--enable-nested-virtualization`) remains documented as a secondary worker fallback if needed.
