import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import { fileURLToPath } from "node:url";
import {
  CreateRunRequestSchema,
  type RuntimeConfig,
} from "@twincut/contracts";
import { createPgPool, PgSqlExecutor, TwinCutJournal } from "@twincut/db";
import type { MetricsRegistry, StructuredLogger } from "@twincut/telemetry";
import { createVirtaxProvider, type VirtaxProvider } from "@twincut/virtax";
import { CleanupCoordinator } from "./cleanup.js";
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

const RETAIL_MANIFEST = fileURLToPath(new URL("../../../fixtures/retail-v1/manifest.json", import.meta.url));

export function loadRetailManifest(manifestPath = RETAIL_MANIFEST): RetailManifest {
  return JSON.parse(fs.readFileSync(manifestPath, "utf8")) as RetailManifest;
}

export async function runRunnerDaemon(opts: {
  config: RuntimeConfig;
  logger: StructuredLogger;
  metrics: MetricsRegistry;
  pollIntervalMs?: number;
  leaseDurationMs?: number;
  healthPort?: number;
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
  const healthPort = opts.healthPort ?? (process.env.RUNNER_HEALTH_PORT ? Number(process.env.RUNNER_HEALTH_PORT) : 0);

  let healthServer: http.Server | null = null;
  if (healthPort > 0) {
    healthServer = http.createServer((req, res) => {
      if (req.url === "/health/live") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true, workerId, mode: opts.config.TWINCUT_MODE }));
        return;
      }
      if (req.url === "/metrics") {
        res.writeHead(200, { "content-type": "text/plain; version=0.0.4" });
        res.end(opts.metrics.toPrometheusText());
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve, reject) => {
      healthServer!.once("error", reject);
      healthServer!.listen(healthPort, "0.0.0.0", () => resolve());
    });
  }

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

  // Requests that failed wait until every other one had its turn.
  const failedReconciles = new Set<number>();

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
        let reconcileId: number | undefined;
        try {
          const pendingRec = await journal.claimPendingReconcile(failedReconciles);
          if (!pendingRec) failedReconciles.clear();
          else {
            reconcileId = pendingRec.requestEventId;
            const cleanup = new CleanupCoordinator(provider, journal, cluster, opts.logger, opts.metrics, harness);
            const baseline = await cleanup.captureBaseline();
            const report = await cleanup.reconcileRun(baseline, pendingRec.runId, { dryRun: false, apply: true });
            const debt = report.inventoryDiff.clean
              ? 0
              : report.inventoryDiff.residualOwnedMachines.length +
                report.inventoryDiff.residualOwnedDisks.length +
                report.inventoryDiff.residualOwnedPoints.length +
                report.inventoryDiff.residualOwnedNetworks.length;
            await journal.completeReconcile(pendingRec.runId, report as unknown as Record<string, unknown>, debt);
            continue;
          }
        } catch (err) {
          if (reconcileId !== undefined) failedReconciles.add(reconcileId);
          opts.logger.error("runner_reconcile_failed", {
            errorCode: "RECONCILE_ERROR",
            detail: err instanceof Error ? err.message : String(err),
          });
        }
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
        let wasCancelled = false;

        if (req.scenario === "retail-v1") {
          const manifest = loadRetailManifest();
          const aliases = req.lineAliases && req.lineAliases.length > 0
            ? req.lineAliases
            : manifest.selectedLines.map((l) => l.lineAlias);
          for (const alias of aliases) {
            if (await journal.isCancelRequested(claimed.id)) {
              wasCancelled = true;
              break;
            }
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
            if (res.cancelled) {
              wasCancelled = true;
              break;
            }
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
          wasCancelled = Boolean(res.cancelled || (await journal.isCancelRequested(claimed.id)));
        }

        const finalStatus = wasCancelled ? "CANCELLED" : overallClean && overallVerified ? "COMPLETED" : "FAILED";
        await journal.updateRunStatus(
          claimed.id,
          claimed.generation,
          finalStatus,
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
    if (healthServer) {
      await new Promise<void>((resolve) => healthServer!.close(() => resolve()));
    }
    await harness?.close();
    await provider.close();
    await pool.end();
  }
}
