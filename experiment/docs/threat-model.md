# TwinCut Threat Model & Security Boundaries

## Trust Boundaries
1. **Operator -> TLS Gateway -> Control API (`experiment/apps/api`)**:
   - Authenticates via verified OIDC JWT (`issuer`, `audience`, `exp`) or signed same-origin session cookie.
   - Enforces workspace membership & RBAC (`viewer`, `operator`, `administrator`).
   - Rejects forged identity headers outside trusted ingress.
   - Never holds `VIRTAX_API_KEY` or `virtax` SDK runtime permissions (`parseRuntimeConfig(..., "api")` fails closed if `VIRTAX_API_KEY` is present).
2. **Control API -> PostgreSQL (`experiment/packages/db`) -> Runner (`experiment/apps/runner`)**:
   - API only writes validated `CreateRunRequest` records into PostgreSQL (`QUEUED`), never executes VM operations or shell commands.
   - Single-writer runner claims runs transactionally via `lease_owner` + `generation` fencing.
3. **Runner -> Virtax Control Plane (`experiment/packages/virtax`)**:
   - Only the runner reads `VIRTAX_API` and `VIRTAX_API_KEY` from private runtime mounts.
   - `TWINCUT_MODE=live` fails closed if `FakeVirtaxProvider` is ever selected.
4. **Trial MicroVMs (`experiment/guests/booking`)**:
   - Every trial spawns fresh siblings on a dedicated per-trial private network with explicit `egress: false` (deny-all internet egress) and zero public routes.
   - `bind-peer` validates the runner-approved receiver IP and performs a fresh nonce roundtrip before ungating.
   - In-guest `control.py` speaks JSON over a mode-`0600` local socket with strict allowlisted commands and zero shell interpolation.

## Threats & Mitigations
| Threat | Mitigation |
|---|---|
| Privileged runner compromise / secret leak | API/web containers lack `VIRTAX_API_KEY`; `StructuredLogger` & `record_run.py` redact secrets, cookies, retry keys, and DB URLs; `NEBIUS_API_KEY`/`NEBIUS_SECRET_KEY` scoped strictly to Nebius S3 endpoints. |
| Malicious run inputs / arbitrary code / image injection | `CreateRunRequestSchema` allows only `booking-v1` and `retail-v1` with pinned digests (`FIXTURE_IMAGE` with `@sha256:` in live mode); raw uploads, arbitrary URLs, and raw point downloads are forbidden. |
| Stale identities / cross-history mixing | `historyId` + `trialId` + monotonically increasing `sequence` checked on every guest control request; unsealed or mismatched histories are rejected. |
| Unsafe peer binding / cross-branch reachability | Guests start gated; `bind-peer` verifies nonce on the dedicated per-trial network; negative cross-branch probes verify isolation. |
| Resource exhaustion / leaked cloud spend | `MAX_ACTIVE_PAIRS=1`, `ALLOW_NEW_RUNS=false` default in staging/prod, hard `CAPTURE_TIMEOUT_MS`/`TRIAL_TIMEOUT_MS` budgets, dependency-ordered cleanup, and `reconcile` dry-run/apply. |
| Cross-workspace data reads / SSE leaks | Every run, trial, event stream, and report query filters by authenticated `workspace_id` and validates membership role. |
| Accidental publication of memory / customer PII | UCI Online Retail ingestion reads only `InvoiceNo`, `StockCode`, `Quantity`, `UnitPrice`, hashes `InvoiceNo` into pseudonymous groups, ignores raw text, and keeps raw `.xlsx`/`.zip` out of Git and containers. |
