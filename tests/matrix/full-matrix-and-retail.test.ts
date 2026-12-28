import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { verifyRecordedArtifacts } from "../../packages/domain/src/index.js";
import {
  createLocalProviderWithHarness,
  escapeCsvCell,
  exportSuiteCsv,
  newRunId,
  runTwinCutSuite,
} from "../../apps/runner/src/index.js";
import { MetricsRegistry, StructuredLogger } from "../../packages/telemetry/src/index.js";

describe("Phases 07-09: 5-point capture, isolated pairs, 24-cell normal & shuffled matrices, and UCI retail replay", () => {
  it("runs the full 24-cell normal and shuffled matrices via real Python SQLite guests with clean teardown", async () => {
    const { provider, harness } = createLocalProviderWithHarness();
    const logger = new StructuredLogger("test-matrix", { sink: () => undefined });
    const metrics = new MetricsRegistry();

    try {
      const normal = await runTwinCutSuite(
        { provider, journal: null, logger, metrics, harness },
        {
          runId: newRunId(),
          mode: "local",
          scenario: "booking-v1",
          fixtureDigest: "booking-v1-control",
          fixtureImage: "twincut-guest:local",
          cluster: "local-python-sqlite",
          pairs: ["P0", "P1", "P2", "A0", "A1", "A2"],
          policies: ["fresh", "stable", "guard", "witness"],
        },
      );

      expect(normal.summary.total).toBe(24);
      expect(normal.summary.matched).toBe(24);
      expect(normal.summary.unsafe).toBe(5);
      expect(normal.summary.counts).toEqual({
        PASS: 16,
        DUP: 3,
        MISSING: 2,
        BLOCK: 3,
        CONFLICT: 0,
        UNKNOWN: 0,
      });
      expect(normal.cleanupClean).toBe(true);
      expect(normal.offlineVerification.ok).toBe(true);

      // Shuffled order must yield identical counts and verdicts
      const shuffled = await runTwinCutSuite(
        { provider, journal: null, logger, metrics, harness },
        {
          runId: newRunId(),
          mode: "local",
          scenario: "booking-v1",
          fixtureDigest: "booking-v1-control",
          fixtureImage: "twincut-guest:local",
          cluster: "local-python-sqlite",
          pairs: ["P0", "P1", "P2", "A0", "A1", "A2"],
          policies: ["fresh", "stable", "guard", "witness"],
          shuffleSeed: 424242,
        },
      );

      expect(shuffled.summary).toEqual(normal.summary);
      expect(shuffled.cleanupClean).toBe(true);
      expect(shuffled.offlineVerification.ok).toBe(true);

      // Independent verifier detects a deleted observation
      const tamperedArtifacts = structuredClone(normal.trials.map((t) => t.artifact));
      tamperedArtifacts[0]!.classifierInput.afterReceiver = null;
      const checkTampered = verifyRecordedArtifacts(
        tamperedArtifacts.map((a) => a.slotId),
        tamperedArtifacts,
      );
      expect(checkTampered.ok).toBe(false);

      // CSV export escapes spreadsheet formula prefixes
      expect(escapeCsvCell("=cmd|' /C calc'!A0")).toBe("'=cmd|' /C calc'!A0");
      const csv = exportSuiteCsv(normal);
      expect(csv).toContain("P2,stable,DUP,DUP,true,true");
    } finally {
      await harness.close();
      await provider.close();
    }
  }, 60_000);

  it("replays a real pinned UCI retail-v1 line showing P2 stable DUP vs P2 guard PASS", async () => {
    const manifestPath = path.resolve(process.cwd(), "fixtures/retail-v1/manifest.json");
    const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as {
      datasetDigest: string;
      selectedLines: Array<{
        lineId: string;
        lineAlias: string;
        stockCode: string;
        quantity: number;
        unitPriceGbp: string;
        canonicalPayload: string;
      }>;
    };
    const line1 = manifest.selectedLines[0]!;

    const { provider, harness } = createLocalProviderWithHarness();
    const logger = new StructuredLogger("test-retail", { sink: () => undefined });
    const metrics = new MetricsRegistry();

    try {
      const res = await runTwinCutSuite(
        { provider, journal: null, logger, metrics, harness },
        {
          runId: newRunId(),
          mode: "local",
          scenario: "retail-v1",
          fixtureDigest: manifest.datasetDigest,
          fixtureImage: "twincut-guest:local",
          cluster: "local-python-sqlite",
          pairs: ["P2"],
          policies: ["stable", "guard"],
          intent: line1.lineId,
          expectedPayload: line1.canonicalPayload,
          lineAlias: line1.lineAlias,
          stockCode: line1.stockCode,
          quantity: line1.quantity,
          unitPriceGbp: line1.unitPriceGbp,
        },
      );

      expect(res.trials).toHaveLength(2);
      expect(res.trials[0]!.classification.observed).toBe("DUP");
      expect(res.trials[1]!.classification.observed).toBe("PASS");
      expect(res.cleanupClean).toBe(true);
      expect(res.offlineVerification.ok).toBe(true);
    } finally {
      await harness.close();
      await provider.close();
    }
  }, 30_000);
});
