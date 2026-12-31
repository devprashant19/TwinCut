# Demonstration of the restore experiment, 170 seconds

This page is about the [first part](../README.md) of the project.

## Timeline (170 seconds)
1. **0:00–0:15 (15s)** — Show two healthy services and explain how independent checkpoint skew creates hidden duplicate writes (`P2`) or confirmed missing orders (`A0`).
2. **0:15–0:40 (25s)** — Walk through the five quiescent source checkpoints (`P`, `R0`, `R1`, `A`, `R2`) and verify RAM marker equality.
3. **0:40–1:10 (30s)** — Run `P2 stable`: sender holds volatile key `k` in RAM without a receipt while receiver SQLite lost its cache entry (`R2`). Show the 2-row `DUP` outcome.
4. **1:10–1:40 (30s)** — Run `P2 guard` on fresh siblings: receiver inspects durable `effects` before issuing, recovers original receipt `1`, and leaves 1 row (`PASS`).
5. **1:40–2:05 (25s)** — Run `A0 guard`: sender holds confirmed receipt `1` while receiver SQLite is empty (`R0`). Guard refuses retry (`BLOCK`) instead of losing or fabricating state.
6. **2:05–2:30 (25s)** — Display the 24-cell matrix (`16 PASS, 3 DUP, 2 MISSING, 3 BLOCK`), shuffled invariance, and cold disk-only control (marker changes on cold boot).
7. **2:30–2:50 (20s)** — Verify cleanup (`make -C experiment inventory MODE=local`) and minimal one-command local reproduction (`make -C experiment smoke MODE=local`).

## Scope & Recorded Live Evidence
Local mode executes authentic Python 3.12 + SQLite + HTTP guest transactions under `FakeVirtaxProvider`. The recorded ~97s live demonstration captures actual `virtax v0.1.25` memory-bearing microVM forks, cold-boot negative control, live HTTPS Next.js console, 72/72 live evaluation metrics (`booking-v1` + `retail-v1`), and verified cloud teardown across the hybrid Nebius `eu-west1` + AWS `us-east-1` (`m8i-flex.2xlarge`) stack over WireGuard.
