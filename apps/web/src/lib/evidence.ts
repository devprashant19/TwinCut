import type {
  EffectRow,
  PairSymbol,
  PointSymbol,
  PolicyName,
  SafetyOutcome,
  ScenarioId,
  TwinCutMode,
} from "@twincut/contracts";
import recorded from "./local-evidence.json";

export const PAIRS: readonly PairSymbol[] = ["P0", "P1", "P2", "A0", "A1", "A2"];
export const POLICIES: readonly PolicyName[] = ["fresh", "stable", "guard", "witness"];
const POINT_ORDER: readonly PointSymbol[] = ["P", "R0", "R1", "A", "R2"];

export interface ConsoleCell {
  pair: PairSymbol;
  policy: PolicyName;
  expected: SafetyOutcome | null;
  /** NOT_RUN means no classified trial exists for this cell. It is never filled in from expectations. */
  observed: SafetyOutcome | "NOT_RUN";
  matched: boolean;
  unsafe: boolean;
  /** null until the trial's observations are loaded. */
  beforeRows: EffectRow[] | null;
  afterRows: EffectRow[] | null;
  ackBefore: number | null;
  ackAfter: number | null;
  markerMatches: boolean | null;
  witnessStatus: string | null;
  durationMs: number | null;
  cleanupStatus: string;
  rationale: string;
}

export interface TimelinePoint {
  symbol: PointSymbol;
  pointId: string;
  readinessMs: number;
  capturedSequence: number;
  simulated: boolean;
}

export interface ConsoleRun {
  runId: string;
  mode: TwinCutMode;
  scenario: ScenarioId;
  lineAlias: string;
  status: string;
  updatedAtUtc: string;
  timeline: TimelinePoint[];
  cells: ConsoleCell[];
}

export interface ApiRun {
  id: string;
  mode: TwinCutMode;
  scenario: ScenarioId;
  status: string;
  cleanup_debt: number;
  updated_at: string;
}

export interface ApiTrial {
  id: string;
  pair: PairSymbol;
  policy: PolicyName;
  line_alias: string;
  expected: SafetyOutcome;
  observed: SafetyOutcome | null;
  matched: boolean | null;
  unsafe: boolean | null;
  cleanup_status: string;
  timings_json: Record<string, number> | null;
  explanation: string | null;
}

export interface ApiPoint {
  line_alias: string | null;
  symbol: PointSymbol;
  external_id: string;
  readiness_ms: number;
  captured_sequence: number;
  simulated: boolean;
}

export interface ApiObservation {
  actor: "sender" | "receiver";
  stage: "before" | "after";
  rows_json: EffectRow[];
  confirmation: number | null;
  completeness: boolean;
  marker_matches: boolean | null;
}

const RECORDED_RUNS = recorded as unknown as ConsoleRun[];

/** Evidence recorded by `make console-evidence` from real local guest runs. */
export function getRecordedRun(scenario: ScenarioId, lineAlias = "L-0001"): ConsoleRun {
  const wanted = scenario === "booking-v1" ? "booking" : lineAlias;
  const run = RECORDED_RUNS.find((r) => r.scenario === scenario && r.lineAlias === wanted);
  if (!run) throw new Error(`No recorded evidence for ${scenario} ${wanted}`);
  return run;
}

function notRunCell(pair: PairSymbol, policy: PolicyName, rationale: string): ConsoleCell {
  return {
    pair,
    policy,
    expected: null,
    observed: "NOT_RUN",
    matched: false,
    unsafe: false,
    beforeRows: null,
    afterRows: null,
    ackBefore: null,
    ackAfter: null,
    markerMatches: null,
    witnessStatus: null,
    durationMs: null,
    cleanupStatus: "NONE",
    rationale,
  };
}

function liveCell(trial: ApiTrial, observations: readonly ApiObservation[] | undefined): ConsoleCell {
  const find = (actor: ApiObservation["actor"], stage: ApiObservation["stage"]) =>
    observations?.find((o) => o.actor === actor && o.stage === stage && o.completeness);
  const senderBefore = find("sender", "before");
  const senderAfter = find("sender", "after");
  return {
    pair: trial.pair,
    policy: trial.policy,
    expected: trial.expected,
    observed: trial.observed!,
    matched: trial.matched === true,
    unsafe: trial.unsafe !== false,
    beforeRows: find("receiver", "before")?.rows_json ?? null,
    afterRows: find("receiver", "after")?.rows_json ?? null,
    ackBefore: senderBefore?.confirmation ?? null,
    ackAfter: senderAfter?.confirmation ?? null,
    markerMatches:
      senderBefore && senderAfter
        ? senderBefore.marker_matches === true && senderAfter.marker_matches === true
        : null,
    witnessStatus: trial.policy === "witness" ? "REQUIRED_BY_POLICY" : "NOT_CONSULTED",
    durationMs: Math.round(Object.values(trial.timings_json ?? {}).reduce((a, b) => a + (Number(b) || 0), 0)),
    cleanupStatus: trial.cleanup_status,
    rationale: trial.explanation ?? "No explanation recorded.",
  };
}

/** Builds the console view of a live run using only what the control API returned. */
export function buildLiveRun(input: {
  run: ApiRun | null;
  trials: readonly ApiTrial[];
  points: readonly ApiPoint[];
  observations: Readonly<Record<string, readonly ApiObservation[]>>;
  lineAlias: string;
}): ConsoleRun {
  const scenario = input.run?.scenario ?? "booking-v1";
  const aliases = new Set([
    ...input.trials.map((t) => t.line_alias),
    ...input.points.map((p) => p.line_alias ?? "booking"),
  ]);
  const requestedAlias = scenario === "booking-v1" ? "booking" : input.lineAlias;
  const lineAlias = aliases.has(requestedAlias) ? requestedAlias : ([...aliases][0] ?? requestedAlias);
  const reason = input.run ? "No classified trial for this cell in the selected run." : "No live run is loaded.";
  return {
    runId: input.run?.id ?? "",
    mode: input.run?.mode ?? "live",
    scenario,
    lineAlias,
    status: input.run?.status ?? "NOT_LOADED",
    updatedAtUtc: input.run?.updated_at ?? "",
    timeline: input.points
      .filter((p) => (p.line_alias ?? "booking") === lineAlias)
      .sort((a, b) => POINT_ORDER.indexOf(a.symbol) - POINT_ORDER.indexOf(b.symbol))
      .map((p) => ({
        symbol: p.symbol,
        pointId: p.external_id,
        readinessMs: p.readiness_ms,
        capturedSequence: p.captured_sequence,
        simulated: p.simulated,
      })),
    cells: PAIRS.flatMap((pair) =>
      POLICIES.map((policy) => {
        const trial = input.trials.find(
          (t) => t.pair === pair && t.policy === policy && t.line_alias === lineAlias,
        );
        return trial?.observed ? liveCell(trial, input.observations[trial.id]) : notRunCell(pair, policy, reason);
      }),
    ),
  };
}
