import fullStrict from "../../../../evidence/live/full-strict.json";
import longStrict from "../../../../evidence/live/long-strict.json";
import orders from "../../../../evidence/live/orders.json";
import plain from "../../../../evidence/live/plain.json";
import roundsStrict from "../../../../evidence/live/rounds-strict.json";
import speed from "../../../../evidence/live/speed.json";
import speedElsewhere from "../../../../evidence/live/speed-elsewhere.json";
import tour from "../../../../evidence/live/tour.json";
import workers from "../../../../evidence/live/workers.json";
import pgStrict from "../../../../evidence/live/postgres-strict.json";

/** Every figure on the page comes from the files that the test runs wrote. None is typed in by hand. */

export const REPO = "https://github.com/devprashant19/TwinCut";

export interface Line {
  at: number;
  who: string;
  text: string;
}

export interface Scene {
  id: string;
  tab: string;
  title: string;
  what: string;
  length: number;
  lines: Line[];
}

export interface Loss {
  how: string;
  backMs: number;
}

const ABOUT = [
  { id: "crash", tab: "Crash the machine", what: "One client asks Redis for the next number, again and again, on one connection. Redis keeps nothing on disk." },
  { id: "poison", tab: "A request that kills it", what: "A stranger sends a request that crashes Redis. It crashes the copy too, so that one request is taken out." },
  { id: "postgres", tab: "An open transaction", what: "psql is in the middle of a transaction, with a temporary table that exists nowhere else." },
  { id: "rewind", tab: "Undo a FLUSHALL", what: "Somebody deletes everything. The log goes back to right before that request." },
];

export const scenes: Scene[] = tour.scenes.map((s, i) => {
  const start = s.lines[0]!.at;
  const lines = s.lines.map((l) => ({ ...l, at: l.at - start }));
  return { ...ABOUT[i]!, title: s.name, length: lines.at(-1)!.at + 1200, lines };
});
export const tourRun = tour.run;

const median = (of: number[]) => of.toSorted((a, b) => a - b)[Math.floor(of.length / 2)]!;
const backs = longStrict.rounds.map((r) => r.back_ms);

export const losses: Loss[] = longStrict.rounds.map((r) => ({ how: r.how, backMs: r.back_ms }));

export const long = {
  run: longStrict.run,
  times: longStrict.recovered,
  writes: longStrict.verdict.acknowledged_writes,
  lost: longStrict.verdict.lost,
  doubled: longStrict.verdict.doubled,
  broken: longStrict.verdict.broken,
  medianMs: median(backs),
  longestMs: Math.max(...backs),
  longestWaitS: longStrict.verdict.longest_wait_s,
};

const heard = (times: number, v: typeof plain.verdict) => ({
  times,
  gone: v.lost + v.forgotten,
  doubled: v.doubled,
  breaks: v.breaks,
  longestWaitS: v.longest_wait_s,
});
export const side = {
  twincut: heard(roundsStrict.recovered, roundsStrict.verdict as unknown as typeof plain.verdict),
  plain: heard(plain.rounds, plain.verdict),
};

export const full = {
  run: fullStrict.run,
  writes: fullStrict.verdict.acknowledged_writes,
  perSecond: fullStrict.answers_per_second,
  longestWaitS: fullStrict.verdict.longest_wait_s,
  lost: fullStrict.verdict.lost,
};

export const shop = { ...orders.verdict, times: orders.rounds.length };
export const pg = { ...pgStrict.verdict, times: pgStrict.rounds.length };

export const moved = {
  times: workers.rounds.length,
  writes: workers.verdict.acknowledged_writes,
  lost: workers.verdict.lost,
  broken: workers.verdict.broken,
  fastestMs: Math.min(...workers.rounds.map((r) => r.back_ms)),
  slowestMs: Math.max(...workers.rounds.map((r) => r.back_ms)),
};

const at8 = (from: typeof speed.rows, way: string) => from.find((r) => r.way === way && r.connections === 8 && r.pipeline === 1)!.requests_per_second;
export const cost = [speed, speedElsewhere].map((s) => ({
  on: s.worker.replace(/\(R\)/g, "").replace(/^\d+ x /, ""),
  direct: at8(s.rows, "direct"),
  gated: at8(s.rows, "strict"),
}));
