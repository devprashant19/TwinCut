/**
 * Runs the local matrix for booking-v1 and every pinned retail line, verifies each report offline,
 * and writes the condensed evidence that the operator console shows in local mode.
 */
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import type { PointSymbol } from "../packages/contracts/src/index.js";
import { verifyRecordedArtifacts } from "../packages/domain/src/index.js";
import { MetricsRegistry, StructuredLogger } from "../packages/telemetry/src/index.js";
import { createLocalProviderWithHarness } from "../apps/runner/src/guest-bridge.js";
import { loadRetailManifest } from "../apps/runner/src/daemon.js";
import { newRunId, runTwinCutSuite, type SuiteRunResult } from "../apps/runner/src/matrix.js";
import type { ConsoleCell, ConsoleRun } from "../../apps/web/src/lib/evidence.js";

const OUT_FILE = fileURLToPath(new URL("../../apps/web/src/lib/local-evidence.json", import.meta.url));
const PAIRS = ["P0", "P1", "P2", "A0", "A1", "A2"] as const;
const POLICIES = ["fresh", "stable", "guard", "witness"] as const;
const POINTS: readonly PointSymbol[] = ["P", "R0", "R1", "A", "R2"];

function condense(result: SuiteRunResult, lineAlias: string): ConsoleRun {
  const check = verifyRecordedArtifacts(
    result.plannedSlotIds,
    result.trials.map((t) => t.artifact),
  );
  if (!check.ok || !result.cleanupClean) {
    throw new Error(`Refusing to record ${result.runId}: ${check.errors.join("; ") || "cleanup not clean"}`);
  }
  const cells = result.trials.map((t): ConsoleCell => {
    const ev = t.artifact.classifierInput;
    const before = ev.beforeSender!;
    const after = ev.afterSender!;
    return {
      pair: t.pair,
      policy: t.policy,
      expected: t.evaluation.expected,
      observed: t.classification.observed,
      matched: t.evaluation.matched,
      unsafe: t.classification.unsafe,
      beforeRows: ev.beforeReceiver!.effectRows,
      afterRows: ev.afterReceiver!.effectRows,
      ackBefore: before.acknowledgedReceipt,
      ackAfter: after.acknowledgedReceipt,
      markerMatches: before.markerMatches === true && after.markerMatches === true,
      witnessStatus: ev.witness.required ? `COMMITTED (receipt ${ev.witness.originalReceipt})` : "NOT_CONSULTED",
      durationMs: Math.round(Object.values(t.timingsMs).reduce((a, b) => a + b, 0)),
      cleanupStatus: t.cleanupClean ? "CLEAN" : "UNCERTAIN",
      rationale: t.classification.explanation,
    };
  });
  return {
    runId: result.runId,
    mode: result.mode,
    scenario: result.scenario,
    lineAlias,
    status: "COMPLETED",
    updatedAtUtc: new Date().toISOString(),
    timeline: POINTS.map((symbol) => {
      const pt = result.history.points[symbol]!;
      return {
        symbol,
        pointId: pt.externalId,
        readinessMs: pt.readinessMs,
        capturedSequence: pt.capturedSequence,
        simulated: pt.simulated,
      };
    }),
    cells,
  };
}

async function main(): Promise<void> {
  const logger = new StructuredLogger("console-evidence");
  const metrics = new MetricsRegistry();
  const { provider, harness } = createLocalProviderWithHarness();
  const base = {
    mode: "local" as const,
    fixtureImage: "local-harness",
    cluster: "local-python-sqlite",
    pairs: PAIRS,
    policies: POLICIES,
  };
  const deps = { provider, journal: null, logger, metrics, harness };
  const runs: ConsoleRun[] = [];
  try {
    const booking = await runTwinCutSuite(deps, {
      ...base,
      runId: newRunId(),
      scenario: "booking-v1",
      fixtureDigest: "booking-v1-control",
    });
    runs.push(condense(booking, "booking"));

    const manifest = loadRetailManifest();
    for (const line of manifest.selectedLines) {
      const retail = await runTwinCutSuite(deps, {
        ...base,
        runId: newRunId(),
        scenario: "retail-v1",
        fixtureDigest: manifest.datasetDigest,
        intent: line.lineId,
        expectedPayload: line.canonicalPayload,
        lineAlias: line.lineAlias,
        stockCode: line.stockCode,
        quantity: line.quantity,
        unitPriceGbp: line.unitPriceGbp,
      });
      runs.push(condense(retail, line.lineAlias));
    }
  } finally {
    await harness.close();
    await provider.close();
  }
  fs.writeFileSync(OUT_FILE, `${JSON.stringify(runs)}\n`, "utf8");
  console.log(JSON.stringify({ ok: true, runs: runs.length, trials: runs.reduce((n, r) => n + r.cells.length, 0) }));
}

await main();
