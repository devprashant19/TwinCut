import type { PairSymbol, PolicyName, SafetyOutcome } from "@twincut/contracts";
import type { ClassificationResult } from "./oracle.js";

export const ALL_PAIRS: readonly PairSymbol[] = ["P0", "P1", "P2", "A0", "A1", "A2"];
export const ALL_POLICIES: readonly PolicyName[] = ["fresh", "stable", "guard", "witness"];

/**
 * Immutable expectation table matching TwinCut reference/expected.json.
 * Used ONLY to grade completed classifications; never fed into classifyTrial().
 */
export const EXPECTED_MATRIX: Readonly<
  Record<PairSymbol, Readonly<Record<PolicyName, SafetyOutcome>>>
> = {
  P0: { fresh: "PASS", stable: "PASS", guard: "PASS", witness: "BLOCK" },
  P1: { fresh: "DUP", stable: "PASS", guard: "PASS", witness: "PASS" },
  P2: { fresh: "DUP", stable: "DUP", guard: "PASS", witness: "PASS" },
  A0: { fresh: "MISSING", stable: "MISSING", guard: "BLOCK", witness: "BLOCK" },
  A1: { fresh: "PASS", stable: "PASS", guard: "PASS", witness: "PASS" },
  A2: { fresh: "PASS", stable: "PASS", guard: "PASS", witness: "PASS" },
};

export interface MatrixCellSpec {
  slotIndex: number;
  pair: PairSymbol;
  policy: PolicyName;
}

export interface EvaluatedCell {
  pair: PairSymbol;
  policy: PolicyName;
  expected: SafetyOutcome;
  observed: SafetyOutcome;
  matched: boolean;
  unsafe: boolean;
  evidenceComplete: boolean;
  explanation: string;
}

export function buildMatrixCells(): MatrixCellSpec[] {
  const cells: MatrixCellSpec[] = [];
  let idx = 0;
  for (const pair of ALL_PAIRS) {
    for (const policy of ALL_POLICIES) {
      cells.push({ slotIndex: idx++, pair, policy });
    }
  }
  return cells;
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffleMatrixCells(
  cells: readonly MatrixCellSpec[],
  seed: number,
): MatrixCellSpec[] {
  const out = [...cells];
  const rand = mulberry32(seed);
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

export function evaluateAgainstExpected(
  pair: PairSymbol,
  policy: PolicyName,
  classification: ClassificationResult,
): EvaluatedCell {
  const expected = EXPECTED_MATRIX[pair][policy];
  const matched =
    classification.evidenceComplete &&
    classification.observed === expected &&
    classification.invariantViolations.every((v) => v === "duplicate_effect" || v === "confirmed_sender_missing_effect");

  return {
    pair,
    policy,
    expected,
    observed: classification.observed,
    matched,
    unsafe: classification.unsafe,
    evidenceComplete: classification.evidenceComplete,
    explanation: classification.explanation,
  };
}

export function summarizeOutcomes(cells: readonly EvaluatedCell[]): {
  total: number;
  matched: number;
  unsafe: number;
  counts: Record<SafetyOutcome, number>;
} {
  const counts: Record<SafetyOutcome, number> = {
    PASS: 0,
    DUP: 0,
    MISSING: 0,
    BLOCK: 0,
    CONFLICT: 0,
    UNKNOWN: 0,
  };
  let matched = 0;
  let unsafe = 0;
  for (const c of cells) {
    counts[c.observed] += 1;
    if (c.matched) matched += 1;
    if (c.unsafe) unsafe += 1;
  }
  return { total: cells.length, matched, unsafe, counts };
}
