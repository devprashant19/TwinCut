# Commands of the restore experiment (GNU Make / mingw32-make compatible): make -C experiment smoke
# They run at the root of the repository, and paths given to them start there.
SHELL := $(if $(ComSpec),cmd.exe,/bin/sh)
MODE ?= local
RUN_ID ?=
EVIDENCE_DIR ?=

.PHONY: bootstrap doctor lint typecheck test build test-local smoke matrix inventory reconcile ingest verify-data benchmark replay test-e2e verify-evidence console-evidence audit cloud-inventory cloud-reap aws-inventory aws-reap

bootstrap:
	pnpm install --frozen-lockfile

doctor:
	pnpm exec tsx experiment/scripts/doctor.ts --mode $(MODE)

lint:
	pnpm run experiment:lint

typecheck:
	pnpm run experiment:typecheck

test:
	pnpm run experiment:test

build:
	pnpm run experiment:build

test-local:
	pnpm run experiment:test:local

smoke:
	pnpm experiment smoke --mode $(MODE)

matrix:
	pnpm experiment matrix --mode $(MODE)

inventory:
	pnpm experiment inventory --mode $(MODE)

reconcile:
	pnpm experiment reconcile --mode $(MODE) $(if $(RUN_ID),--run-id $(RUN_ID),)

ingest:
	pnpm experiment ingest

verify-data:
	pnpm experiment verify-data

benchmark:
	pnpm experiment benchmark --mode $(MODE)

replay:
	pnpm experiment replay --mode $(MODE)

test-e2e:
	pnpm run experiment:test:e2e

verify-evidence:
	pnpm exec tsx experiment/scripts/verify-evidence.ts $(if $(REPORT),--report $(REPORT),$(if $(EVIDENCE_DIR),--dir $(EVIDENCE_DIR),))

console-evidence:
	pnpm exec tsx experiment/scripts/record-console-evidence.ts

audit:
	pnpm exec tsx experiment/scripts/verify-evidence.ts --audit

cloud-inventory:
	pnpm exec tsx experiment/scripts/nebius-reap.ts

cloud-reap:
	pnpm exec tsx experiment/scripts/nebius-reap.ts --apply

aws-inventory:
	pnpm exec tsx experiment/scripts/aws-reap.ts

aws-reap:
	pnpm exec tsx experiment/scripts/aws-reap.ts --apply
