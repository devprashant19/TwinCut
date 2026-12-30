import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  CreateRunRequestSchema,
  type RuntimeConfig,
} from "@twincut/contracts";
import { createPgPool, PgSqlExecutor, TwinCutJournal } from "@twincut/db";
import type { MetricsRegistry, StructuredLogger } from "@twincut/telemetry";
import { createVirtaxProvider, type VirtaxProvider } from "@twincut/virtax";
import { createLocalProviderWithHarness, type PythonGuestHarness } from "./guest-bridge.js";
import { runTwinCutSuite } from "./matrix.js";

export interface RetailLineFixture {
  lineId: string;
  lineAlias: string;
  stockCode: string;
  quantity: number;
  unitPriceGbp: string;
  canonicalPayload: string;
}

export interface RetailManifest {
  datasetDigest: string;
  selectedLines: RetailLineFixture[];
}

export function loadRetailManifest(manifestPath = path.resolve(process.cwd(), "fixtures/retail-v1/manifest.json")): RetailManifest {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as RetailManifest;
}

export async function runRunnerDaemon(opts: {
  config: RuntimeConfig;
  logger: StructuredLogger;
  metrics: MetricsRegistry;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  signal?: AbortSignal;
}): Promise<void> {
  if (!opts.config.DATABASE_URL) {
    throw new Error("Runner daemon requires DATABASE_URL");
  }
  const pool = createPgPool(opts.config.DATABASE_URL);
  const journal = new TwinCutJournal(new PgSqlExecutor(pool));

  const localSetup = opts.config.TWINCUT_MODE === "local" ? createLocalProviderWithHarness() : null;
  const provider: VirtaxProvider = localSetup ? localSetup.provider : createVirtaxProvider(opts.config);
  const harness: PythonGuestHarness | undefined = localSetup?.harness;
  const cluster = opts.config.TWINCUT_MODE === "local" ? "local-python-sqlite" : "live-virtax";
  const workerId = `${os.hostname()}-${process.pid}`;
  const pollMs = opts.pollIntervalMs ?? 1500;
  const leaseMs = opts.leaseDurationMs ?? 600_000;

  let stopping = false;
  const stop = () => {
    stopping = true;
  };
  opts.signal?.addEventListener("abort", stop);
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);

  opts.logger.info("runner_daemon_started", {
    workerId,
    mode: opts.config.TWINCUT_MODE,
    cluster,
  });

  try {
    while (!stopping) {
      let claimed = null;
      try {
        claimed = await journal.claimNextRun(workerId, leaseMs);
      } catch (err) {
        opts.logger.error("runner_claim_failed", {
          errorCode: "DB_ERROR",
          detail: err instanceof Error ? err.message : String(err),
        });
      }

      if (!claimed) {
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }

      if (claimed.cancel_requested) {
        await journal.updateRunStatus(claimed.id, claimed.generation, "CANCELLED");
        continue;
      }

      const parsed = CreateRunRequestSchema.safeParse(claimed.request_body_json);
      if (!parsed.success) {
        await journal.appendEvent(claimed.id, "RUN_ERROR", {
          errorCode: "INVALID_RUN_REQUEST",
          detail: parsed.error.issues.map((i) => i.message).join("; "),
        });
        await journal.updateRunStatus(claimed.id, claimed.generation, "FAILED");
        continue;
      }

      const req = parsed.data;
      try {
        await journal.updateRunStatus(claimed.id, claimed.generation, "RUNNING");

        let overallClean = true;
        let overallVerified = true;

        if (req.scenario === "retail-v1") {
          const manifest = loadRetailManifest();
          const aliases = req.lineAliases && req.lineAliases.length > 0
            ? req.lineAliases
            : manifest.selectedLines.map((l) => l.lineAlias);
          for (const alias of aliases) {
            const line = manifest.selectedLines.find((l) => l.lineAlias === alias);
            if (!line) throw new Error(`Unknown retail line alias: ${alias}`);
            const res = await runTwinCutSuite(
              { provider, journal, logger: opts.logger, metrics: opts.metrics, harness },
              {
                runId: claimed.id,
                mode: claimed.mode,
                scenario: "retail-v1",
                fixtureDigest: manifest.datasetDigest,
                fixtureImage: opts.config.FIXTURE_IMAGE,
                cluster,
                pairs: req.pairs,
                policies: req.policies,
                intent: line.lineId,
                expectedPayload: line.canonicalPayload,
                lineAlias: line.lineAlias,
                stockCode: line.stockCode,
                quantity: line.quantity,
                unitPriceGbp: line.unitPriceGbp,
                hardenedConcurrent: req.hardenedConcurrent,
              },
            );
            overallClean = overallClean && res.cleanupClean;
            overallVerified = overallVerified && res.offlineVerification.ok;
          }
        } else {
          const res = await runTwinCutSuite(
            { provider, journal, logger: opts.logger, metrics: opts.metrics, harness },
            {
              runId: claimed.id,
              mode: claimed.mode,
              scenario: "booking-v1",
              fixtureDigest: "booking-v1-control",
              fixtureImage: opts.config.FIXTURE_IMAGE,
              cluster,
              pairs: req.pairs,
              policies: req.policies,
              hardenedConcurrent: req.hardenedConcurrent,
            },
          );
          overallClean = res.cleanupClean;
          overallVerified = res.offlineVerification.ok;
        }

        await journal.updateRunStatus(
          claimed.id,
          claimed.generation,
          overallClean && overallVerified ? "COMPLETED" : "FAILED",
          overallClean ? 0 : 1,
        );
      } catch (err) {
        opts.logger.error("runner_run_failed", {
          runId: claimed.id,
          errorCode: "RUN_EXECUTION_FAILED",
          detail: err instanceof Error ? err.message : String(err),
        });
        await journal
          .appendEvent(claimed.id, "RUN_ERROR", {
            errorCode: "RUN_EXECUTION_FAILED",
            detail: err instanceof Error ? err.message : String(err),
          })
          .catch(() => undefined);
        await journal.updateRunStatus(claimed.id, claimed.generation, "FAILED").catch(() => undefined);
      }
    }
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
    await harness?.close();
    await provider.close();
    await pool.end();
  }
}
