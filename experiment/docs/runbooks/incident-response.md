# TwinCut Incident Response & Key Rotation Runbook

## Alert Triggers & First-Responder Actions
| Alert | Severity | Immediate Action | Resume Only When |
|---|---|---|---|
| `ISOLATION_VIOLATION` | Critical | Freeze new admissions (`ALLOW_NEW_RUNS=false`), preserve inventory, inspect guest network egress & route tables | Negative cross-branch probes pass on newly created branches |
| `STALLED_OPERATION` | Warn/Critical | Check `operations` table for `INTENT`/`AMBIGUOUS` older than `TRIAL_TIMEOUT_MS`; do not resubmit blindly | Operation reconciled (`reconcile --run-id ... --apply`) |
| `CLEANUP_DEBT_NONZERO` | Critical | Run `make -C experiment inventory MODE=...` and `make -C experiment reconcile RUN_ID=...` (dry-run first, then `--apply` on verified owned resources) | `inventoryDiff.clean === true` and sentinel survived |
| `DISK_LOST_OR_FAILED` | Critical | Quarantine affected run, inspect Virtax disk/pool status (`vx disk list`) | Pool healthy and fresh history captured |
| `WORKER_UNAVAILABLE` | Critical | Stop admissions, record affected trial IDs, verify worker `/dev/kvm` and storage | Worker returns and baseline fork/cold probe passes |
| `NO_CONTROL_LEADER` | Critical | Halt dispatch, inspect Virtax control nodes and PostgreSQL journal connectivity | Control leader elected and `/health/ready` returns 200 |

## Runner Key Rotation Drill
1. Set `ALLOW_NEW_RUNS=false` and wait for active trials to reach `CLOSED` and `CLEAN`.
2. Provision new scoped runner API key in Virtax control plane; mount into runner runtime secret only (never API/web).
3. Restart runner service (`docker compose -f experiment/infra/compose/release.yaml up -d --wait runner`) and verify heartbeat + `make -C experiment doctor MODE=live`.
4. Revoke old runner key and confirm requests using the revoked key fail with `FORBIDDEN` (`403`).
5. Re-enable `ALLOW_NEW_RUNS=true` after smoke test (`P2 stable/guard`, `A0 guard`, `A1 stable`) passes.
