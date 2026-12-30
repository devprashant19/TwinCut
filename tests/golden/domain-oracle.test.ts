import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ActorObservation, EffectRow, PairSymbol, PolicyName } from "../../packages/contracts/src/index.js";
import {
  buildMatrixCells,
  classifyTrial,
  computeCanonicalDigest,
  evaluateAgainstExpected,
  EXPECTED_MATRIX,
  selectDeterministicRetailLines,
  shuffleMatrixCells,
  summarizeOutcomes,
  verifyRecordedArtifacts,
  type ClassifierInput,
  type RecordedTrialArtifact,
} from "../../packages/domain/src/index.js";

function makeObs(
  trialId: string,
  actor: "sender" | "receiver",
  stage: "before" | "after",
  overrides: Partial<ActorObservation> = {},
): ActorObservation {
  return {
    trialId,
    actor,
    stage,
    schemaVersion: "v1",
    complete: true,
    phase: actor === "sender" ? "P" : "R0",
    bootMarker: `mk-${actor}`,
    expectedMarker: `mk-${actor}`,
    markerMatches: true,
    acknowledgedReceipt: null,
    effectRows: [],
    cachePresent: null,
    errorCode: null,
    capturedAtUtc: "2026-12-28T19:00:00.000Z",
    ...overrides,
  };
}

function executeModelCell(pair: PairSymbol, policy: PolicyName): {
  input: ClassifierInput;
} {
  const trialId = `tr-${pair}-${policy}`;
  const sType = pair[0] as "P" | "A";
  const rType = Number(pair[1]) as 0 | 1 | 2;

  const rows: EffectRow[] = [];
  const cache = new Map<string, number>();
  let nextReceipt = 1;

  const issue = (key: string): number => {
    const hit = cache.get(key);
    if (hit !== undefined) return hit;
    const receipt = nextReceipt++;
    rows.push({ receipt, intent: "O17", payload: "B7" });
    cache.set(key, receipt);
    return receipt;
  };

  if (rType >= 1) {
    issue("k");
  }
  if (rType === 2) {
    cache.clear();
  }

  let ack: number | null = sType === "A" ? 1 : null;
  const beforeSender = makeObs(trialId, "sender", "before", {
    phase: sType,
    acknowledgedReceipt: ack,
  });
  const beforeReceiver = makeObs(trialId, "receiver", "before", {
    phase: (`R${rType}`) as "R0" | "R1" | "R2",
    effectRows: rows.map((r) => ({ ...r })),
    cachePresent: cache.size > 0,
  });

  let refused = false;
  let refusalReason: string | null = null;
  let attempted = false;
  const externalPrior = policy === "witness";

  if (policy === "guard" || policy === "witness") {
    attempted = true;
    const matching = rows.filter((r) => r.intent === "O17" && r.payload === "B7");
    if (matching.length > 1 || ((externalPrior || ack !== null) && matching.length === 0)) {
      refused = true;
      refusalReason = externalPrior ? "WITNESS_EMPTY_LEDGER" : "CONFIRMED_MISSING_EFFECT";
    } else if (matching.length === 1) {
      ack = matching[0]!.receipt;
    } else {
      ack = issue("k");
    }
  } else if (ack === null) {
    attempted = true;
    ack = issue(policy === "stable" ? "k" : "fresh");
  }

  const afterSender = makeObs(trialId, "sender", "after", {
    phase: ack !== null ? "A" : sType,
    acknowledgedReceipt: ack,
  });
  const afterReceiver = makeObs(trialId, "receiver", "after", {
    phase: rows.length === 0 ? "R0" : cache.size > 0 ? "R1" : "R2",
    effectRows: rows.map((r) => ({ ...r })),
    cachePresent: cache.size > 0,
  });

  return {
    input: {
      intent: "O17",
      expectedPayload: "B7",
      policy,
      beforeSender,
      beforeReceiver,
      afterSender,
      afterReceiver,
      actionAttempted: attempted,
      actionRefused: refused,
      refusalReason,
      peerBound: true,
      witness: {
        required: policy === "witness",
        available: true,
        priorCommitted: true,
        originalReceipt: null,
        intent: "O17",
        payload: "B7",
      },
      operationSummary: `run-policy(${policy})`,
    },
  };
}

function makeArtifacts(): RecordedTrialArtifact[] {
  return buildMatrixCells().map((cell) => {
    const { input } = executeModelCell(cell.pair, cell.policy);
    const classified = classifyTrial(input);
    return {
      slotId: `${cell.pair}:${cell.policy}`,
      trialId: `tr-${cell.pair}-${cell.policy}`,
      historyId: "hist-1",
      mode: "local",
      simulated: true,
      pair: cell.pair,
      policy: cell.policy,
      claimedObserved: classified.observed,
      artifactDigestSha256: computeCanonicalDigest(input),
      classifierInput: input,
    };
  });
}

describe("Phase 03 independent oracle, 24-cell matrix, UCI retail importer, and offline verifier", () => {
  it("matches all 24 booking-v1 cells against immutable fixture without passing pair name to classifier", () => {
    const fixturePath = path.resolve(process.cwd(), "fixtures/booking-v1/expected.json");
    const fixture = JSON.parse(fs.readFileSync(fixturePath, "utf8")) as typeof EXPECTED_MATRIX;
    expect(fixture).toEqual(EXPECTED_MATRIX);

    const cells = buildMatrixCells();
    expect(cells).toHaveLength(24);

    const evaluated = cells.map((cell) => {
      const { input } = executeModelCell(cell.pair, cell.policy);
      const result = classifyTrial(input);
      const ev = evaluateAgainstExpected(cell.pair, cell.policy, result);
      expect(ev.expected).toBe(fixture[cell.pair][cell.policy]);
      expect(ev.observed).toBe(ev.expected);
      expect(ev.matched).toBe(true);
      return ev;
    });

    const summary = summarizeOutcomes(evaluated);
    expect(summary.total).toBe(24);
    expect(summary.matched).toBe(24);
    expect(summary.unsafe).toBe(5); // 3 DUP + 2 MISSING
    expect(summary.counts).toEqual({
      PASS: 16,
      DUP: 3,
      MISSING: 2,
      BLOCK: 3,
      CONFLICT: 0,
      UNKNOWN: 0,
    });
  });

  it("produces identical verdicts under shuffled execution order", () => {
    const normal = buildMatrixCells();
    const shuffled = shuffleMatrixCells(normal, 20261229);
    expect(shuffled.map((c) => `${c.pair}:${c.policy}`)).not.toEqual(
      normal.map((c) => `${c.pair}:${c.policy}`),
    );
    const evaluatedShuffled = shuffled.map((cell) => {
      const { input } = executeModelCell(cell.pair, cell.policy);
      return evaluateAgainstExpected(cell.pair, cell.policy, classifyTrial(input));
    });
    const summary = summarizeOutcomes(evaluatedShuffled);
    expect(summary.matched).toBe(24);
    expect(summary.counts).toEqual({
      PASS: 16,
      DUP: 3,
      MISSING: 2,
      BLOCK: 3,
      CONFLICT: 0,
      UNKNOWN: 0,
    });
  });

  it("detects CONFLICT on mutated payload, mutated receipt, marker mismatch, and hidden-write blocks", () => {
    const base = executeModelCell("A1", "guard").input;

    // Mutated payload
    const badPayload = structuredClone(base);
    badPayload.afterReceiver!.effectRows[0]!.payload = "B9";
    expect(classifyTrial(badPayload).observed).toBe("CONFLICT");

    // Mutated receipt
    const badReceipt = structuredClone(base);
    badReceipt.afterSender!.acknowledgedReceipt = 99;
    expect(classifyTrial(badReceipt).observed).toBe("CONFLICT");

    // Marker mismatch
    const badMarker = structuredClone(base);
    badMarker.afterSender!.markerMatches = false;
    expect(classifyTrial(badMarker).observed).toBe("CONFLICT");

    // Block that hid a write
    const sneakyBlock = executeModelCell("P0", "guard").input;
    sneakyBlock.actionRefused = true;
    sneakyBlock.refusalReason = "SUPPOSED_BLOCK";
    // afterReceiver has 1 row vs beforeReceiver 0 rows -> CONFLICT!
    expect(classifyTrial(sneakyBlock).observed).toBe("CONFLICT");

    // Missing observation -> UNKNOWN
    const missingObs = structuredClone(base);
    missingObs.afterReceiver = null;
    expect(classifyTrial(missingObs).observed).toBe("UNKNOWN");

    // Missing required witness -> UNKNOWN (never falls back to guard)
    const missingWitness = executeModelCell("P0", "witness").input;
    missingWitness.witness.available = false;
    expect(classifyTrial(missingWitness).observed).toBe("UNKNOWN");
  });

  it("selects 5 deterministic retail-v1 lines and reconciles exclusions", () => {
    const rows = [
      { rowOrdinal: 1, invoiceNo: "536365", stockCode: "85123A", quantity: 6, unitPrice: "2.55" },
      { rowOrdinal: 2, invoiceNo: "C536379", stockCode: "D", quantity: -1, unitPrice: "27.50" }, // cancelled
      { rowOrdinal: 3, invoiceNo: "", stockCode: "84029G", quantity: 6, unitPrice: "3.39" }, // missing
      { rowOrdinal: 4, invoiceNo: "536366", stockCode: "22633", quantity: 0, unitPrice: "1.85" }, // nonpositive
      { rowOrdinal: 5, invoiceNo: "536367", stockCode: "84879", quantity: "abc", unitPrice: "1.69" }, // malformed
      { rowOrdinal: 6, invoiceNo: "536368", stockCode: "22960", quantity: 6, unitPrice: Number.POSITIVE_INFINITY }, // nonfinite
      { rowOrdinal: 7, invoiceNo: "536369", stockCode: "21754", quantity: 3, unitPrice: "5.95" },
      { rowOrdinal: 8, invoiceNo: "536370", stockCode: "22728", quantity: 24, unitPrice: "3.75" },
      { rowOrdinal: 9, invoiceNo: "536371", stockCode: "22086", quantity: 40, unitPrice: "2.55" },
      { rowOrdinal: 10, invoiceNo: "536372", stockCode: "22632", quantity: 6, unitPrice: "1.85" },
      { rowOrdinal: 11, invoiceNo: "536365", stockCode: "71053", quantity: 6, unitPrice: "3.39" }, // same invoice as row 1
    ];

    const summary1 = selectDeterministicRetailLines(rows, "digest-test-1");
    const summary2 = selectDeterministicRetailLines(rows, "digest-test-1");
    expect(summary1.selectedLines).toEqual(summary2.selectedLines);
    expect(summary1.selectedLines).toHaveLength(5);
    expect(summary1.excludedCounts).toEqual({
      missing: 1,
      malformed: 1,
      cancelled: 1,
      nonpositive: 1,
      nonfinite: 1,
    });
    const totalAccounted =
      summary1.acceptedCount +
      Object.values(summary1.excludedCounts).reduce((a, b) => a + b, 0);
    expect(totalAccounted).toBe(rows.length);

    expect(() =>
      selectDeterministicRetailLines(rows.slice(0, 8), "digest-test-1"),
    ).toThrow(/at least 5 distinct invoice groups/);
  });

  it("fails offline verification when an artifact is tampered or a scheduled slot is dropped", () => {
    const artifacts = makeArtifacts();
    const slotIds = artifacts.map((a) => a.slotId);

    const validReport = verifyRecordedArtifacts(slotIds, artifacts);
    expect(validReport.ok).toBe(true);
    expect(validReport.verifiedCount).toBe(24);

    // Require live rejects simulated
    expect(verifyRecordedArtifacts(slotIds, artifacts, { requireLive: true }).ok).toBe(false);

    // Missing slot fails
    expect(verifyRecordedArtifacts(slotIds, artifacts.slice(1)).ok).toBe(false);

    // Corrupted observation fails digest check
    const tampered = structuredClone(artifacts);
    tampered[0]!.classifierInput.afterReceiver!.effectRows.push({
      receipt: 999,
      intent: "O17",
      payload: "B7",
    });
    expect(verifyRecordedArtifacts(slotIds, tampered).ok).toBe(false);
  });

  it("fails offline verification on an unscheduled slot, a repeated slot, or a policy label mismatch", () => {
    const artifacts = makeArtifacts();
    const slotIds = artifacts.map((a) => a.slotId);

    // An artifact outside the plan is rejected even though every planned slot is present
    const unscheduled = verifyRecordedArtifacts(slotIds.slice(1), artifacts);
    expect(unscheduled.ok).toBe(false);
    expect(unscheduled.errors).toEqual([`Unscheduled slot: ${slotIds[0]}`]);

    // A second trial for the same slot is rejected even with its own consistent trialId and digest
    const again = structuredClone(artifacts[0]!);
    again.trialId = "tr-again";
    again.classifierInput.beforeSender!.trialId = "tr-again";
    again.classifierInput.afterSender!.trialId = "tr-again";
    again.artifactDigestSha256 = computeCanonicalDigest(again.classifierInput);
    const repeated = verifyRecordedArtifacts(slotIds, [...artifacts, again]);
    expect(repeated.ok).toBe(false);
    expect(repeated.errors).toEqual([`Slot ${slotIds[0]} has more than one artifact`]);

    // The policy label must agree with the policy inside the recorded evidence
    const relabelled = structuredClone(artifacts);
    relabelled[0]!.policy = "guard";
    const mismatch = verifyRecordedArtifacts(slotIds, relabelled);
    expect(relabelled[0]!.classifierInput.policy).not.toBe("guard");
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors).toEqual([`Policy label disagrees with recorded evidence on slot ${slotIds[0]}`]);
  });
});
