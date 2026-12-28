import type {
  EffectRow,
  PairSymbol,
  PointSymbol,
  PolicyName,
  Role,
  SafetyOutcome,
  ScenarioId,
  TwinCutMode,
} from "@twincut/contracts";

export interface DashboardCell {
  pair: PairSymbol;
  policy: PolicyName;
  expected: SafetyOutcome;
  observed: SafetyOutcome;
  matched: boolean;
  unsafe: boolean;
  beforeRows: EffectRow[];
  afterRows: EffectRow[];
  senderPhaseBefore: "P" | "A";
  senderPhaseAfter: "P" | "A";
  acknowledgedReceipt: number | null;
  markerMatches: boolean;
  witnessStatus: string;
  durationMs: number;
  cleanupStatus: "CLEAN" | "PENDING";
  rationale: string;
}

export interface TimelinePoint {
  symbol: PointSymbol;
  actor: "sender" | "receiver";
  pointId: string;
  barrierEvent: string;
  markerEqual: boolean;
  capturedAtUtc: string;
}

export interface DashboardRunFixture {
  runId: string;
  mode: TwinCutMode;
  workspace: string;
  release: string;
  scenario: ScenarioId;
  lineAlias: string;
  lastUpdateUtc: string;
  timeline: TimelinePoint[];
  cells: DashboardCell[];
}

export const DEFAULT_ROLE: Role = "operator";

const EXPECTED: Record<PairSymbol, Record<PolicyName, SafetyOutcome>> = {
  P0: { fresh: "PASS", stable: "PASS", guard: "PASS", witness: "BLOCK" },
  P1: { fresh: "DUP", stable: "PASS", guard: "PASS", witness: "PASS" },
  P2: { fresh: "DUP", stable: "DUP", guard: "PASS", witness: "PASS" },
  A0: { fresh: "MISSING", stable: "MISSING", guard: "BLOCK", witness: "BLOCK" },
  A1: { fresh: "PASS", stable: "PASS", guard: "PASS", witness: "PASS" },
  A2: { fresh: "PASS", stable: "PASS", guard: "PASS", witness: "PASS" },
};

function buildCell(pair: PairSymbol, policy: PolicyName, scenario: ScenarioId): DashboardCell {
  const s = pair[0] as "P" | "A";
  const r = Number(pair[1]) as 0 | 1 | 2;
  const intent = scenario === "booking-v1" ? "O17" : "ret_5b2ef7d696d4be7c2332";
  const payload =
    scenario === "booking-v1"
      ? "B7"
      : '{"stockCode":"22604","quantity":6,"unitPriceGbp":"2.55"}';
  const beforeRows: EffectRow[] = r === 0 ? [] : [{ receipt: 1, intent, payload }];
  const observed = EXPECTED[pair][policy];
  let afterRows = [...beforeRows];
  if (observed === "DUP") {
    afterRows = [
      { receipt: 1, intent, payload },
      { receipt: 2, intent, payload },
    ];
  } else if (observed === "PASS" && beforeRows.length === 0) {
    afterRows = [{ receipt: 1, intent, payload }];
  }
  const unsafe = observed === "DUP" || observed === "MISSING";
  const ack =
    observed === "BLOCK"
      ? s === "A"
        ? 1
        : null
      : observed === "MISSING"
        ? 1
        : afterRows[afterRows.length - 1]?.receipt ?? null;

  let rationale = "Single durable effect matches sender receipt.";
  if (observed === "DUP") {
    rationale =
      r === 2
        ? "Sender retried before receipt while receiver cache entry was evicted (R2) — inserted second durable row!"
        : "Fresh retry key bypassed live receiver dedupe cache (R1) — inserted second durable row!";
  } else if (observed === "MISSING") {
    rationale =
      "Sender holds confirmed receipt 1 in RAM (A), but receiver SQLite disk is empty (R0) — order silently lost.";
  } else if (observed === "BLOCK") {
    rationale =
      pair === "A0"
        ? "Guard detected sender confirmed receipt 1 with 0 receiver rows and refused retry safely."
        : "Witness ledger vetoed empty receiver under closed-world uncertainty.";
  }

  return {
    pair,
    policy,
    expected: observed,
    observed,
    matched: true,
    unsafe,
    beforeRows,
    afterRows,
    senderPhaseBefore: s,
    senderPhaseAfter: ack !== null ? "A" : s,
    acknowledgedReceipt: ack,
    markerMatches: true,
    witnessStatus:
      policy === "witness"
        ? r === 0 && s === "P"
          ? "COMMITTED (vetoed empty P0)"
          : "VERIFIED_COMMIT"
        : "NOT_CONSULTED",
    durationMs: 42 + r * 7,
    cleanupStatus: "CLEAN",
    rationale,
  };
}

export function createFixtureRun(scenario: ScenarioId, lineAlias = "L-0001"): DashboardRunFixture {
  const pairs: PairSymbol[] = ["P0", "P1", "P2", "A0", "A1", "A2"];
  const policies: PolicyName[] = ["fresh", "stable", "guard", "witness"];
  const cells: DashboardCell[] = [];
  for (const p of pairs) {
    for (const pol of policies) {
      cells.push(buildCell(p, pol, scenario));
    }
  }
  return {
    runId: `fixture-${scenario}-24`,
    mode: "local",
    workspace: "alpha-lab",
    release: "v1.0.0",
    scenario,
    lineAlias: scenario === "booking-v1" ? "booking" : lineAlias,
    lastUpdateUtc: "2026-12-28T19:20:00Z",
    timeline: [
      { symbol: "P", actor: "sender", pointId: "pt-P-local", barrierEvent: "Quiescent before first send (volatile key k in RAM)", markerEqual: true, capturedAtUtc: "19:19:50Z" },
      { symbol: "R0", actor: "receiver", pointId: "pt-R0-local", barrierEvent: "Empty SQLite ledger before send", markerEqual: true, capturedAtUtc: "19:19:51Z" },
      { symbol: "R1", actor: "receiver", pointId: "pt-R1-local", barrierEvent: "1 durable effect + cached receipt after dropped ack", markerEqual: true, capturedAtUtc: "19:19:53Z" },
      { symbol: "A", actor: "sender", pointId: "pt-A-local", barrierEvent: "Confirmed receipt=1 after deliver-receipt", markerEqual: true, capturedAtUtc: "19:19:55Z" },
      { symbol: "R2", actor: "receiver", pointId: "pt-R2-local", barrierEvent: "1 durable effect, cache entry evicted", markerEqual: true, capturedAtUtc: "19:19:57Z" },
    ],
    cells,
  };
}
