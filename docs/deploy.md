# TwinCut Deployment & Rollback Runbook

## Architecture Boundary
- The management Compose stack (`infra/compose/release.yaml`) runs `db`, `migrate`, `api`, `runner`, `web`, and `gateway` on a private management host.
- The Virtax hypervisor (`virtax-control`, `virtax-worker`, `/dev/kvm`, local file pool) runs separately on a dedicated Linux worker (`infra/terraform/nebius`). Never co-locate or upgrade Virtax automatically with web deployments.
- Only `gateway` (TLS Caddy on port 443) is exposed to authorized operators; `/api/*` disables response buffering (`flush_interval -1`) for SSE streams.

## Pre-Deployment Checklist
1. Confirm `scripts/host-preflight.sh` passes `KVM_CREATE_VM` on the Linux worker and `make doctor MODE=live` passes.
2. Build and push immutable `@sha256:` image digests for `api`, `runner`, `web`, and `guests/Containerfile`.
3. Record release manifest (digests, Git revision, `virtax` SDK/CLI/cluster versions, schema version).

## Release Sequence
```sh
docker compose -f infra/compose/release.yaml config --quiet
docker compose -f infra/compose/release.yaml pull
docker compose -f infra/compose/release.yaml up -d --wait db
docker compose -f infra/compose/release.yaml run --rm migrate
docker compose -f infra/compose/release.yaml up -d --wait api runner web gateway
docker compose -f infra/compose/release.yaml ps
```

## Backwards-Compatible Rollback
1. Set `ALLOW_NEW_RUNS=false` via `/api/v1/admin/maintenance` or environment config.
2. Wait for active trials to reach `CLOSED` and `CLEAN` (`make reconcile RUN_ID=...`). Never roll back the PostgreSQL journal to an older point while active effects exist.
3. Redeploy the previous known-good image digests (`TWINCUT_API_IMAGE`, `TWINCUT_RUNNER_IMAGE`, `TWINCUT_WEB_IMAGE`).
4. Confirm one active runner, run `make smoke MODE=live`, verify `make inventory MODE=live` returns clean, then reopen admissions.
