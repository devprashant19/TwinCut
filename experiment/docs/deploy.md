# TwinCut Deployment & Rollback Runbook

## Architecture Boundary
- The management Compose stack (`experiment/infra/compose/release.yaml`) runs `db`, `migrate`, `api`, `runner`, `web`, and `gateway` on a private Nebius management host, alongside Nebius S3-compatible object storage.
- **Worker Placement**: Pure Nebius KVM worker (`experiment/infra/terraform/nebius`) is preferred when nested `svm`/`vmx` is enabled. Where standard Nebius VMs do not expose nested virtualization, deploy the worker via `experiment/infra/terraform/aws-worker` (`m8i-flex.2xlarge` / `m8i.2xlarge`, `cpu_options.nested_virtualization = "enabled"`, IMDSv2 hop-limit `1`, GCP `n2-standard-8` secondary fallback).
- **Encrypted Private Link (`wg0`)**: Connect the Nebius management `runner` to the remote Virtax worker strictly over WireGuard (`UDP 51820` allowed ONLY from the Nebius management `/32`, binding `VIRTAX_API` inside `10.99.0.2:7400` + `VIRTAX_API_KEY`, never exposing TCP `7400` publicly). Configure `wg0` up before bringing up `runner` (`extra_hosts` / host gateway route).
- Only `gateway` (TLS Caddy on port 443) is exposed to authorized operators; `/api/*` disables response buffering (`flush_interval -1`) for SSE streams.

## Pre-Deployment Checklist
1. Confirm `experiment/scripts/host-preflight.sh` passes `KVM_CREATE_VM` on the Linux worker and `make -C experiment doctor MODE=live` passes.
2. Build and push immutable `@sha256:` image digests for `api`, `runner`, `web`, and `experiment/guests/Containerfile`.
3. Record release manifest (digests, Git revision, `virtax` SDK/CLI/cluster versions, schema version).

## Release Sequence
```sh
docker compose -f experiment/infra/compose/release.yaml config --quiet
docker compose -f experiment/infra/compose/release.yaml pull
docker compose -f experiment/infra/compose/release.yaml up -d --wait db
docker compose -f experiment/infra/compose/release.yaml run --rm migrate
docker compose -f experiment/infra/compose/release.yaml up -d --wait api runner web gateway
docker compose -f experiment/infra/compose/release.yaml ps
```

## Backwards-Compatible Rollback
1. Set `ALLOW_NEW_RUNS=false` via `/api/v1/admin/maintenance` or environment config.
2. Wait for active trials to reach `CLOSED` and `CLEAN` (`make -C experiment reconcile RUN_ID=...`). Never roll back the PostgreSQL journal to an older point while active effects exist.
3. Redeploy the previous known-good image digests (`TWINCUT_API_IMAGE`, `TWINCUT_RUNNER_IMAGE`, `TWINCUT_WEB_IMAGE`).
4. Confirm one active runner, run `make -C experiment smoke MODE=live`, verify `make -C experiment inventory MODE=live` returns clean, then reopen admissions.
