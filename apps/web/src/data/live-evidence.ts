import raw from "./live-evidence.json";

export interface LiveRound {
  how: string;
  noticed_ms?: number;
  back_ms: number;
  point_age_ms: number;
  refused_first?: number;
  fed_again: number;
  compared: number;
  excused: number;
  probe_ms: number;
  replay_ms: number;
  down_ms: number;
  from?: string;
  to?: string;
  took?: {
    told: number;
    cleared: number;
    copied: number;
    started: number;
    caught_up: number;
  };
}

export interface RedisVerdict {
  ok: boolean;
  answers: number;
  acknowledged_writes: number;
  counted: number;
  lost: number;
  forgotten: number | null;
  unanswered: number;
  doubled: number;
  connections: number;
  broken: number;
  breaks: number;
  wrong: Record<string, number>;
  longest_wait_s: number;
  answers_per_second: number;
}

export interface FaultScenario {
  fault: string;
  clients: string;
  verdict: RedisVerdict;
}

export interface SpeedRow {
  way: string;
  connections: number;
  pipeline: number;
  requests_per_second: number;
  p50_ms: number;
  p99_ms: number;
  rounds: number[];
}

export interface CoreRow {
  round: number;
  where: string;
  connections: number;
  requests_per_second: number;
  guest_us_per_request: number;
}

export interface TourLine {
  offsetMs: number;
  who: string;
  text: string;
}

export interface TourScene {
  name: string;
  totalLines: number;
  lines: TourLine[];
}

/** One line of the list of all runs. */
export interface RunLine {
  /** Its file in evidence/live. */
  name: string;
  what: string;
  run: string;
  /** How many losses, changes or questions there were in it. */
  times: number;
  writes: number;
  /** Confirmed writes that were gone. Null where nobody could count them at the end. */
  lost: number | null;
  doubled: number;
  broken: number;
  longest_wait_s: number;
}

/** Eight clients at a limited pace, and a machine that is lost a few times. */
export interface PacedRun {
  run: string;
  commit: string;
  every_ms: number;
  rate: number;
  asked_for: number;
  recovered: number;
  min_back_ms: number;
  max_back_ms: number;
  verdict: RedisVerdict;
}

/** A cluster that loses a worker again and again, with more on it than the machine. */
export interface ServersRun {
  run: string;
  commit: string;
  dead_after_s: number;
  rounds: Array<{ how: string; back_ms: number }>;
  verdict: RedisVerdict;
}

/** A gate that took the address and the connections of a machine in use, and then the machine was lost a few times. */
export interface StepInRun {
  run: string;
  commit: string;
  turns: string;
  mirror: boolean;
  recovered: number;
  stepped_in: {
    met: number;
    passing: number;
    pause_ms: number;
    /** When each step was over, in milliseconds since the machine was told to halt. Only `prepared` was before that. */
    took: Record<string, number>;
    watched: { answers: number; longest_wait_ms: number; half_within_ms: number };
  };
  verdict: RedisVerdict;
}

/** Each round is a request that was hidden among those of the clients, and then looked for. */
export interface PastRun {
  run: string;
  commit: string;
  /** So many machines look at once. */
  beside: number;
  answers_per_second: number;
  rounds: Array<{ inputs: number; looks: number; took_ms: number; place: number; scene: Record<string, number> }>;
  verdict: RedisVerdict;
}

/** Each round is a value that somebody changed from inside the machine, and that was found and undone. */
export interface HealRun {
  run: string;
  commit: string;
  rounds: Array<{
    points: number;
    looks: number;
    /** Each copy that was looked at, by the time of its point as seen from the change. */
    seen: Array<{ since_change_ms: number; changed: boolean; took_ms: number }>;
    audit_ms: number;
    between_ms: number;
    requests_since: number;
    heal_ms: number;
    pause_ms: number;
  }>;
  verdict: RedisVerdict;
}

export const LIVE_EVIDENCE = raw as {
  generatedAt: string;
  fullStrict: {
    run: string;
    commit: string;
    turns: string;
    every_ms: number;
    answers_per_second: number;
    software: string;
    asked_for: number;
    recovered: number;
    rounds: LiveRound[];
    verdict: RedisVerdict;
  };
  longStrict: {
    run: string;
    commit: string;
    asked_for: number;
    recovered: number;
    verdict: RedisVerdict;
    median_back_ms: number;
    p95_back_ms: number;
    max_back_ms: number;
    second_tries: number;
    sample_rounds: LiveRound[];
  };
  plain: { verdict: RedisVerdict; roundsCount: number };
  roundsStrict: PacedRun;
  roundsStandby: PacedRun;
  roundsQueued: PacedRun;
  fullQueued: PacedRun;
  gates: ServersRun;
  inside: ServersRun;
  stepIn: StepInRun[];
  past: PastRun;
  heal: HealRun;
  roundsFree: { asked_for: number; recovered: number; verdict: RedisVerdict };
  longFree: { asked_for: number; recovered: number; verdict: RedisVerdict };
  pgStrict: {
    run: string;
    software: string;
    turns: string;
    transactions_per_second: { direct: number; gated: number };
    rounds: LiveRound[];
    verdict: {
      pgbench_counted: number;
      history_holds: number;
      failed: number;
      clients_aborted: number;
      accounts_match_history: boolean;
      open_transaction_told: string[];
    };
  };
  pgFree: {
    run: string;
    software: string;
    turns: string;
    transactions_per_second: { direct: number; gated: number };
    rounds: LiveRound[];
    verdict: {
      pgbench_counted: number;
      history_holds: number;
      failed: number;
      clients_aborted: number;
      accounts_match_history: boolean;
      open_transaction_told: string[];
    };
  };
  orders: {
    run: string;
    software: string;
    rounds: LiveRound[];
    verdict: {
      confirmed: number;
      stored: number;
      charges: number;
      charged_twice: number;
      confirmed_and_not_charged: number;
      confirmed_twice: number;
      wrong_receipt: number;
      confirmed_and_not_stored: number;
      broken_connections: number;
      longest_wait_ms: number;
    };
  };
  over: {
    run: string;
    software: string;
    verdict: {
      keys_before: number;
      keys_after: number;
      last_key_in_the_point: string;
      writes: string;
      address_kept: boolean;
      unkeep_refused: boolean;
      took_ms: number;
    };
  };
  rewind: {
    run: string;
    software: string;
    verdict: {
      keys_before: number;
      keys_after_flushall: number;
      keys_after_rewind: number;
      last_key: string;
      written_after_flushall: string;
      took_ms: number;
      newest_point: string;
      came_back_from: string;
    };
  };
  faults: { run: string; software: string; results: FaultScenario[] };
  software: {
    run: string;
    losses_each: number;
    clients: number;
    /** `because` is what is in its answers that no copy could say again. One that did not even start has no figures. */
    results: Array<{ software: string; ok: boolean; answers?: number; losses?: Array<{ how: string; back_ms: number }>; longest_wait_s?: number; because?: string }>;
  };
  /** What the same losses did with a safeguard taken out of the gate, and with all of them. */
  safeguards: { run: string; commit: string; rows: Array<{ name: string; without: string; with: string }> };
  workers: {
    run: string;
    software: string;
    workers: number;
    dead_after_s: number;
    asked_for: number;
    rounds: LiveRound[];
    verdict: RedisVerdict;
  };
  speed: { run: string; worker: string; rows: SpeedRow[] };
  speedElsewhere: { run: string; worker: string; rows: SpeedRow[] };
  cores: { run: string; worker: string; rows: CoreRow[] };
  tour: { run: string; scenes: TourScene[] };
  runs: RunLine[];
};
