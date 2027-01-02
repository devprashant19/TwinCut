import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rows, type Side } from "../../../live/safeguards.js";

const LIVE_DIR = fileURLToPath(new URL("../../../evidence/live", import.meta.url));
const OUT_FILE = fileURLToPath(new URL("../src/data/live-evidence.json", import.meta.url));

function readJson<T = Record<string, unknown>>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(LIVE_DIR, name), "utf8")) as T;
}

interface TourScene {
  name: string;
  lines: { at: number; who: string; text: string }[];
}

/** Eight clients at a limited pace, and a machine that is lost a few times. */
interface PacedRun {
  run: string;
  commit: string;
  every_ms: number;
  rate: number;
  asked_for: number;
  recovered: number;
  rounds: Array<{ how: string; noticed_ms: number; back_ms: number }>;
  verdict: Record<string, unknown>;
}

function pacedRun({ run, commit, every_ms, rate, asked_for, recovered, rounds, verdict }: PacedRun) {
  const back = rounds.map((r) => r.back_ms);
  return { run, commit, every_ms, rate, asked_for, recovered, min_back_ms: Math.min(...back), max_back_ms: Math.max(...back), verdict };
}

/** Only what the site shows of a run. */
const shown = (run: Record<string, unknown>, keys: string[]) => Object.fromEntries(keys.map((k) => [k, run[k]]));

const fullStrict = readJson<{
  run: string;
  commit: string;
  turns: string;
  every_ms: number;
  answers_per_second: number;
  software: string;
  asked_for: number;
  recovered: number;
  rounds: Record<string, unknown>[];
  verdict: Record<string, unknown>;
}>("full-strict.json");

const longStrict = readJson<{
  run: string;
  commit: string;
  turns: string;
  every_ms: number;
  rate: number;
  answers_per_second: number;
  software: string;
  asked_for: number;
  recovered: number;
  rounds: Array<{ how: string; back_ms: number; down_ms: number; point_age_ms: number; noticed_ms: number; fed_again: number }>;
  verdict: Record<string, unknown>;
}>("long-strict.json");

const plain = readJson<{ rounds: number; verdict: Record<string, unknown> }>("plain.json");
const roundsStrict = readJson<PacedRun>("rounds-strict.json");
const roundsStandby = readJson<PacedRun>("rounds-strict-standby.json");
const roundsQueued = readJson<PacedRun>("rounds-queued.json");
const fullQueued = readJson<PacedRun>("full-queued.json");
const gates = readJson<Record<string, unknown>>("gates.json");
const inside = readJson<Record<string, unknown>>("inside.json");
const stepIn = ["step-in.json", "step-in-queued.json", "step-in-mirror.json"].map((name) => readJson<Record<string, unknown>>(name));
const past = readJson<Record<string, unknown>>("past.json");
const heal = readJson<Record<string, unknown>>("heal.json");
const roundsFree = readJson<Record<string, unknown>>("rounds-free.json");
const longFree = readJson<Record<string, unknown>>("long-free.json");
const pgStrict = readJson<Record<string, unknown>>("postgres-strict.json");
const pgFree = readJson<Record<string, unknown>>("postgres-free.json");
const orders = readJson<Record<string, unknown>>("orders.json");
const over = readJson<Record<string, unknown>>("over.json");
const rewind = readJson<Record<string, unknown>>("rewind.json");
const faults = readJson<Record<string, unknown>>("faults.json");
const software = readJson<Record<string, unknown>>("software.json");
const controls = readJson<{ run: string; commit: string; results: Side[] }>("controls.json");
const workers = readJson<Record<string, unknown>>("workers.json");
const speed = readJson<{ run: string; commit: string; worker: string; rows: Record<string, unknown>[] }>("speed.json");
const speedElsewhere = readJson<{ run: string; commit: string; worker: string; rows: Record<string, unknown>[] }>("speed-elsewhere.json");
const cores = readJson<{ run: string; commit: string; worker: string; rows: Record<string, unknown>[] }>("cores.json");
const tourRaw = readJson<{ run: string; commit: string; scenes: TourScene[] }>("tour.json");

const backTimes = longStrict.rounds.map((r) => r.back_ms).sort((a, b) => a - b);
const longStrictStats = {
  run: longStrict.run,
  commit: longStrict.commit,
  asked_for: longStrict.asked_for,
  recovered: longStrict.recovered,
  verdict: longStrict.verdict,
  median_back_ms: backTimes[Math.floor(backTimes.length / 2)] ?? 0,
  p95_back_ms: backTimes[Math.floor(backTimes.length * 0.95)] ?? 0,
  max_back_ms: backTimes[backTimes.length - 1] ?? 0,
  second_tries: longStrict.rounds.filter((r) => r.refused_first > 0).length,
  sample_rounds: longStrict.rounds.slice(0, 12),
};

// Keep tour lines compact while preserving key events + smooth counter transitions
const tourCompact = {
  run: tourRaw.run,
  commit: tourRaw.commit,
  scenes: tourRaw.scenes.map((s) => {
    const startAt = s.lines[0]?.at ?? 0;
    const picked: Array<{ offsetMs: number; who: string; text: string }> = [];
    for (let i = 0; i < s.lines.length; i++) {
      const line = s.lines[i]!;
      const keepAll = line.who !== "client" || i < 4 || i > s.lines.length - 4 || i % 10 === 0;
      if (keepAll && picked.length < 75) {
        picked.push({ offsetMs: line.at - startAt, who: line.who, text: line.text });
      }
    }
    return { name: s.name, totalLines: s.lines.length, lines: picked };
  }),
};

/** Every run whose clients wrote down what they were told, and what happened in it. */
const RUNS: [name: string, what: string][] = [
  ["rounds-strict", "Losses under load, one request at a time"],
  ["plain", "The same losses with an ordinary restore, without TwinCut"],
  ["rounds-strict-standby", "Losses with a second machine standing by"],
  ["rounds-queued", "Losses with many requests at once, in one order"],
  ["rounds-free", "Losses with requests in any order"],
  ["full-strict", "Losses at full load, one request at a time"],
  ["full-queued", "Losses at full load, many requests at once"],
  ["long-strict", "Losses in a row, as many as we had time for"],
  ["long-free", "Requests in any order, until a race ends another way"],
  ["servers", "On separate servers, the machine's server is cut off or the machine alone is removed"],
  ["servers-gates", "On separate servers, the gate's server is lost"],
  ["workers", "The worker of the machine is lost"],
  ["workers-standby", "The worker of the machine is lost, with one standing by"],
  ["gates", "The worker of the gate is lost"],
  ["inside", "A worker is lost while TwinCut itself runs in the cluster"],
  ["gate-worker", "The worker of a gate without a mirror is lost"],
  ["step-in", "A gate steps in front of a busy machine, which is then lost"],
  ["step-in-queued", "The same with many requests at once"],
  ["step-in-mirror", "The same with a mirror of the gate"],
  ["past", "Moments of the past are asked while the machine works"],
  ["heal", "Changes that no request shows are found and undone"],
  ["heal-standby", "The same with a second machine standing by"],
];
const allRuns = RUNS.map(([name, what]) => {
  const { run, rounds, verdict: v } = readJson<{ run: string; rounds?: number | unknown[]; verdict: Record<string, number | null> }>(`${name}.json`);
  return {
    name,
    what,
    run,
    times: Array.isArray(rounds) ? rounds.length : (rounds ?? 1),
    writes: v.acknowledged_writes,
    // Where nobody could count at the end, nobody knows.
    lost: v.lost || (v.forgotten ?? null),
    doubled: v.doubled,
    broken: (v.broken ?? 0) + (v.breaks ?? 0),
    longest_wait_s: v.longest_wait_s,
  };
});

const bundle = {
  generatedAt: new Date().toISOString(),
  fullStrict,
  longStrict: longStrictStats,
  plain: { verdict: plain.verdict, roundsCount: plain.rounds },
  roundsStrict: pacedRun(roundsStrict),
  roundsStandby: pacedRun(roundsStandby),
  roundsQueued: pacedRun(roundsQueued),
  fullQueued: pacedRun(fullQueued),
  gates: shown(gates, ["run", "commit", "dead_after_s", "rounds", "verdict"]),
  inside: shown(inside, ["run", "commit", "dead_after_s", "rounds", "verdict"]),
  stepIn: stepIn.map((r) => shown(r, ["run", "commit", "turns", "mirror", "stepped_in", "recovered", "verdict"])),
  past: shown(past, ["run", "commit", "beside", "answers_per_second", "rounds", "verdict"]),
  heal: shown(heal, ["run", "commit", "rounds", "verdict"]),
  roundsFree: {
    asked_for: (roundsFree as { asked_for: number }).asked_for,
    recovered: (roundsFree as { recovered: number }).recovered,
    verdict: (roundsFree as { verdict: unknown }).verdict,
  },
  longFree: {
    asked_for: (longFree as { asked_for: number }).asked_for,
    recovered: (longFree as { recovered: number }).recovered,
    verdict: (longFree as { verdict: unknown }).verdict,
  },
  pgStrict,
  pgFree,
  orders,
  over,
  rewind,
  faults,
  software,
  safeguards: { run: controls.run, commit: controls.commit, rows: rows(controls.results).map(([name, , , without, kept]) => ({ name, without, with: kept })) },
  workers,
  speed,
  speedElsewhere,
  cores,
  tour: tourCompact,
  runs: allRuns,
};

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, JSON.stringify(bundle, null, 2));
console.log(`Exported live evidence bundle -> ${OUT_FILE} (${(fs.statSync(OUT_FILE).size / 1024).toFixed(1)} KB)`);
