# TwinCut Release Readiness Checklist

Promotion to shared/live deployment requires real measured evidence for every gate below:

| Gate | Requirement | Status in Repository |
|---|---|---|
| Local CI (`lint`, `typecheck`, `test`, `test:guest`, `build`) | Zero errors, all Vitest + Python guest suites green | Verified locally |
| UCI `retail-v1` dataset pin | Exact SHA-256 digest & 5 deterministic lines (`L-0001..L-0005`) | Verified (`541,909` rows -> `530,104` accepted) |
| Secret & boundary audit | Zero `VIRTAX_API_KEY` in API/web; zero secrets in exports/logs | Verified locally |
| Nebius Object Storage probe | Scoped read-only S3 check | Verified (`HTTP 200`, `buckets=0`) |
| Live Virtax KVM host (`KVM_CREATE_VM` + real fork + cold boot) | Dedicated Linux kernel >= 6.17 `/dev/kvm` host | Verified on AWS `m8i-flex.2xlarge` (kernel `7.0.0-1021-aws`, `virtax v0.1.25`, `wg0` private boundary); pure-Nebius `cpu-d3` blocked upstream |
| Full 72-slot live matrix + rollback/restore drills | 4 smoke + 48 control + 10 booking + 10 retail on frozen digests | Verified (`72/72` matched, offline audit `PASS`, HTTPS/RBAC/SSE/backup/restart/teardown verified) |
