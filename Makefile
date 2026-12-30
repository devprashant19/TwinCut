# TwinCut Unified Command Surface (GNU Make / mingw32-make compatible)
SHELL := $(if $(ComSpec),cmd.exe,/bin/sh)
MODE ?= local
RUN_ID ?=
EVIDENCE_DIR ?=

.PHONY: gate test-gate bootstrap doctor lint typecheck test build test-local smoke matrix inventory reconcile ingest verify-data benchmark replay test-e2e verify-evidence console-evidence audit cloud-inventory cloud-reap aws-inventory aws-reap

gate:
	pnpm run gate

test-gate:
	cd gate && cargo test --release --locked && cargo build --release --locked
	python3 gate/tests/net/run.py

bootstrap:
	pnpm install --frozen-lockfile

doctor:
	pnpm exec tsx scripts/doctor.ts --mode $(MODE)

lint:
	pnpm run lint

typecheck:
	pnpm run typecheck

test:
	pnpm run test

build:
	pnpm run build

test-local:
	pnpm run test:local

smoke:
	pnpm exec tsx apps/cli/src/main.ts smoke --mode $(MODE)

matrix:
	pnpm exec tsx apps/cli/src/main.ts matrix --mode $(MODE)

inventory:
	pnpm exec tsx apps/cli/src/main.ts inventory --mode $(MODE)

reconcile:
	pnpm exec tsx apps/cli/src/main.ts reconcile --mode $(MODE) $(if $(RUN_ID),--run-id $(RUN_ID),)

ingest:
	pnpm exec tsx apps/cli/src/main.ts ingest

verify-data:
	pnpm exec tsx apps/cli/src/main.ts verify-data

benchmark:
	pnpm exec tsx apps/cli/src/main.ts benchmark --mode $(MODE)

replay:
	pnpm exec tsx apps/cli/src/main.ts replay --mode $(MODE)

test-e2e:
	pnpm run test:e2e

verify-evidence:
	pnpm exec tsx scripts/verify-evidence.ts $(if $(REPORT),--report $(REPORT),$(if $(EVIDENCE_DIR),--dir $(EVIDENCE_DIR),))

console-evidence:
	pnpm exec tsx scripts/record-console-evidence.ts

audit:
	pnpm exec tsx scripts/verify-evidence.ts --audit

cloud-inventory:
	pnpm exec tsx scripts/nebius-reap.ts

cloud-reap:
	pnpm exec tsx scripts/nebius-reap.ts --apply

aws-inventory:
	pnpm exec tsx scripts/aws-reap.ts

aws-reap:
	pnpm exec tsx scripts/aws-reap.ts --apply
