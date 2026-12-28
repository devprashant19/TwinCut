# TwinCut Architecture

## Component Boundaries
- **`packages/contracts`**: Versioned Zod schemas (`v1`), startup mode validation (`local` vs `live`), and role boundary enforcement (no network/DB imports).
- **`packages/domain`**: Pure independent safety classifier (`classifyTrial`), 24-cell matrix & seeded shuffle, deterministic UCI `retail-v1` selector, and offline artifact verifier.
- **`packages/db`**: PostgreSQL 16 schema, idempotent migrations, workspace-scoped queries, idempotency-key conflict detection, single-writer lease fencing (`generation`), operation intent journal, and event projection.
- **`packages/virtax`**: Isolated `virtax@0.1.25` adapter (`RealVirtaxProvider`, `FakeVirtaxProvider`, `diffInventory`) enforcing `egress: false` and failing closed if a fake provider is selected in `live` mode.
- **`guests/booking`**: Python 3.12 sender and receiver processes using `sqlite3` WAL transactions, HTTP peer transport, local control socket helper, and pinned `Containerfile`.
- **`apps/runner`**: 5-point quiescent capture, isolated sibling restoration, matrix & retail replay, and dependency-ordered crash-safe cleanup/reconciliation.
- **`apps/api`**: Fastify REST + SSE control plane with RBAC (`viewer`, `operator`, `administrator`), rate limits, maintenance switch, Prometheus `/metrics`, and OpenAPI 3.1.
- **`apps/web`**: Next.js operator dashboard with 5-point timeline, 6×4 matrix, side-by-side `P2 stable` vs `P2 guard` comparison, and accessible inspection drawer.
