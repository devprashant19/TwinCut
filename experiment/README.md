# The restore experiment

What goes wrong when machines that talk to each other are restored from points of different moments. This was the first part of TwinCut, and it is the reason for the gate that the [README](../README.md) describes. The gate, the keeper and `twincut` use nothing from this folder.

Two green VM health checks can hide a duplicate booking (`P2`) or a missing confirmed order (`A0`) whenever independent disk and memory checkpoints are mixed across nodes. The experiment captures five quiescent source checkpoints (`P`, `A`, `R0`, `R1`, `R2`), restores isolated sibling pairs on private deny-all-egress networks, and evaluates four recovery policies (`fresh`, `stable`, `guard`, `witness`) against an independent safety classifier. [The overview](docs/overview.md) says how, and what was run on real machines.

## Run it

At the root of the repository. It needs Node 22, pnpm and Python 3, and no Virtax:

```sh
pnpm install && pnpm experiment:build
pnpm experiment smoke --mode local    # P2 stable DUP, P2 guard PASS, A0 guard BLOCK, A1 stable PASS
pnpm experiment                       # the other commands
pnpm experiment:test:local            # lint, types, and all tests of this folder
```

## What is in here

| | |
| --- | --- |
| [`apps/cli/`](apps/cli) | `pnpm experiment`: smoke, matrix, replay, inventory, reconcile and the rest |
| [`apps/runner/`](apps/runner) | Takes the five points, restores the pairs, runs the matrix and cleans up |
| [`apps/api/`](apps/api) | The control API over runs and reports |
| [`packages/`](packages) | `contracts` (schemas and configuration), `domain` (the classifier and the matrix), `db` (the PostgreSQL journal), `virtax` (the adapter for the SDK, and a fake one), `telemetry` |
| [`guests/`](guests) | The two services, in Python with SQLite |
| [`fixtures/`](fixtures) | The expected matrix, and the pinned lines of the retail data |
| [`infra/`](infra) | Dockerfiles, Compose files, Terraform, monitoring |
| [`scripts/`](scripts), [`tests/`](tests), [`Makefile`](Makefile) | Checks of the host and of reports, clean-up in the cloud, and the tests |

The page `/experiment` of the [site](../apps/web) shows its results, and uses the types in `packages/contracts`.

## Documentation

- [Overview](docs/overview.md)
- [Architecture](docs/architecture.md)
- [Host & Virtax Preflight](docs/host.md)
- [Deployment & Rollback](docs/deploy.md)
- [Release Readiness](docs/release.md)
- [Threat Model](docs/threat-model.md)
- [Incident Response Runbook](docs/runbooks/incident-response.md)
- [UCI Retail Attribution & Filtering](docs/retail-data.md)
- [170s Demo Guide](docs/demo.md)
