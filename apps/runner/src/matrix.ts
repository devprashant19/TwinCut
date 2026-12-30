import crypto from "node:crypto";
import { escapeCsvCell, type PairSymbol, type PolicyName, type ScenarioId, type TwinCutMode } from "@twincut/contracts";
export { escapeCsvCell };
import type { TwinCutJournal } from "@twincut/db";
import {
  buildMatrixCells,
  shuffleMatrixCells,
  summarizeOutcomes,
  verifyRecordedArtifacts,
  type OfflineVerificationReport,
  type RecordedTrialArtifact,
} from "@twincut/domain";
import type { MetricsRegistry, StructuredLogger } from "@twincut/telemetry";
import type { VirtaxProvider } from "@twincut/virtax";
import type { SourceHistoryManifest } from "@twincut/contracts";
import { captureFivePointHistory } from "./capture.js";
import { CleanupCoordinator } from "./cleanup.js";
import type { PythonGuestHarness } from "./guest-bridge.js";
import { executeIsolatedTrial, type TrialExecutionRecord } from "./trial.js";

export interface SuiteRunConfig {
  runId: string;
  mode: TwinCutMode;
  scenario: ScenarioId;
  fixtureDigest: string;
  fixtureImage: string;
  cluster: string;
  pairs: readonly PairSymbol[];
  policies: readonly PolicyName[];
  explicitCells?: ReadonlyArray<{ pair: PairSymbol; policy: PolicyName }>;
  shuffleSeed?: number;
  intent?: string;
  expectedPayload?: string;
  lineAlias?: string;
  stockCode?: string;
  quantity?: number;
  unitPriceGbp?: string;
  hardenedConcurrent?: boolean;
}

export interface SuiteRunResult {
  runId: string;
  mode: TwinCutMode;
  scenario: ScenarioId;
  historyId: string;
  history: SourceHistoryManifest;
  /** Slots fixed before the first trial ran; verification fails if any has no artifact. */
  plannedSlotIds: string[];
  providerKind: "virtax-real" | "virtax-fake";
  trials: TrialExecutionRecord[];
  summary: ReturnType<typeof summarizeOutcomes>;
  offlineVerification: OfflineVerificationReport;
  cleanupClean: boolean;
  cancelled?: boolean;
  firstCounterexamples: Array<{
    outcome: string;
    pair: PairSymbol;
    policy: PolicyName;
    explanation: string;
    replayCommand: string;
  }>;
}



export function exportSuiteCsv(result: SuiteRunResult): string {
  const header = [
    "runId",
    "mode",
    "scenario",
    "lineAlias",
    "pair",
    "policy",
    "expected",
    "observed",
    "matched",
    "unsafe",
    "cleanupClean",
    "explanation",
  ];
  const lines = [header.join(",")];
  for (const t of result.trials) {
    lines.push(
      [
        result.runId,
        result.mode,
        result.scenario,
        t.lineAlias,
        t.pair,
        t.policy,
        t.evaluation.expected,
        t.classification.observed,
        String(t.evaluation.matched),
        String(t.classification.unsafe),
        String(t.cleanupClean),
        t.classification.explanation,
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return lines.join("\n") + "\n";
}

export async function runTwinCutSuite(
  deps: {
    provider: VirtaxProvider;
    journal: TwinCutJournal | null;
    logger: StructuredLogger;
    metrics: MetricsRegistry;
    harness?: PythonGuestHarness;
  },
  cfg: SuiteRunConfig,
): Promise<SuiteRunResult> {
  const cleanup = new CleanupCoordinator(
    deps.provider,
    deps.journal,
    cfg.cluster,
    deps.logger,
    deps.metrics,
    deps.harness,
  );
  const baseline = await cleanup.captureBaseline();

  const intent = cfg.intent ?? "O17";
  const expectedPayload = cfg.expectedPayload ?? "B7";
  const lineAlias = cfg.lineAlias ?? "booking";

  const history = await captureFivePointHistory(
    { ...deps, cleanup },
    {
      runId: cfg.runId,
      mode: cfg.mode,
      scenario: cfg.scenario,
      fixtureDigest: cfg.fixtureDigest,
      fixtureImage: cfg.fixtureImage,
      intent,
      payload: expectedPayload,
      lineAlias: cfg.scenario === "retail-v1" ? lineAlias : null,
      stockCode: cfg.stockCode,
      quantity: cfg.quantity,
      unitPriceGbp: cfg.unitPriceGbp,
      cluster: cfg.cluster,
    },
  );

  // Build requested cells from explicitCells or Cartesian product
  let cells = cfg.explicitCells
    ? cfg.explicitCells.map((c, idx) => ({ slotIndex: idx, pair: c.pair, policy: c.policy }))
    : buildMatrixCells().filter(
        (c) => cfg.pairs.includes(c.pair) && cfg.policies.includes(c.policy),
      );
  if (cfg.shuffleSeed !== undefined) {
    cells = shuffleMatrixCells(cells, cfg.shuffleSeed);
  }

  const plannedSlotIds = cells.map(
    (cell, i) => `${cfg.scenario}:${lineAlias}:${cell.pair}:${cell.policy}:${i}`,
  );

  const trials: TrialExecutionRecord[] = [];
  let cancelled = false;
  try {
    for (let i = 0; i < cells.length; i++) {
      if (deps.journal && (await deps.journal.isCancelRequested(cfg.runId))) {
        cancelled = true;
        await deps.journal.appendEvent(cfg.runId, "RUN_CANCELLED_MID_SUITE", {
          completedTrials: trials.length,
          plannedTrials: cells.length,
        });
        break;
      }
      const cell = cells[i]!;
      const rec = await executeIsolatedTrial(
        { ...deps, cleanup },
        {
          runId: cfg.runId,
          attempt: 1,
          slotId: plannedSlotIds[i]!,
          pair: cell.pair,
          policy: cell.policy,
          history,
          intent,
          expectedPayload,
          lineAlias,
          cluster: cfg.cluster,
          hardenedConcurrent: cfg.hardenedConcurrent,
        },
      );
      trials.push(rec);
    }
  } finally {
    // Release the 5 source points and their frozen snapshot disks only after all dependent trials complete
    const pts = Object.values(history.pointsBySymbol);
    const ptIds = pts.map((p) => p.id);
    const frozenDiskIds = pts.flatMap((p) => p.disks.map((d) => d.diskId));
    await cleanup.disposeTrialResources({
      runId: cfg.runId,
      machineIds: [],
      diskIds: frozenDiskIds,
      networkIds: [],
      pointIds: ptIds,
    });
  }

  const reconcil = await cleanup.reconcileRun(baseline, cfg.runId, { dryRun: true });
  const evaluated = trials.map((t) => t.evaluation);
  const summary = summarizeOutcomes(evaluated);
  const artifacts: RecordedTrialArtifact[] = trials.map((t) => t.artifact);
  const offlineVerification = verifyRecordedArtifacts(
    plannedSlotIds,
    artifacts,
    { requireLive: cfg.mode === "live" },
  );

  const seenOutcomeClasses = new Set<string>();
  const firstCounterexamples: SuiteRunResult["firstCounterexamples"] = [];
  for (const t of trials) {
    if (t.classification.unsafe && !seenOutcomeClasses.has(t.classification.observed)) {
      seenOutcomeClasses.add(t.classification.observed);
      firstCounterexamples.push({
        outcome: t.classification.observed,
        pair: t.pair,
        policy: t.policy,
        explanation: t.classification.explanation,
        replayCommand: `pnpm exec tsx apps/cli/src/main.ts replay --mode ${cfg.mode} --pair ${t.pair} --policy ${t.policy}`,
      });
    }
  }

  return {
    runId: cfg.runId,
    mode: cfg.mode,
    scenario: cfg.scenario,
    historyId: history.manifest.historyId,
    history: history.manifest,
    plannedSlotIds,
    providerKind: deps.provider.kind,
    trials,
    summary,
    offlineVerification,
    cleanupClean: reconcil.inventoryDiff.clean && trials.every((t) => t.cleanupClean),
    cancelled,
    firstCounterexamples,
  };
}

export function newRunId(): string {
  return crypto.randomUUID();
}
