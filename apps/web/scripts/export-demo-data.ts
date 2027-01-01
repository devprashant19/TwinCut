import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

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
const roundsFree = readJson<Record<string, unknown>>("rounds-free.json");
const longFree = readJson<Record<string, unknown>>("long-free.json");
const pgStrict = readJson<Record<string, unknown>>("postgres-strict.json");
const pgFree = readJson<Record<string, unknown>>("postgres-free.json");
const orders = readJson<Record<string, unknown>>("orders.json");
const over = readJson<Record<string, unknown>>("over.json");
const rewind = readJson<Record<string, unknown>>("rewind.json");
const faults = readJson<Record<string, unknown>>("faults.json");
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

const bundle = {
  generatedAt: new Date().toISOString(),
  fullStrict,
  longStrict: longStrictStats,
  plain: { verdict: plain.verdict, roundsCount: plain.rounds },
  roundsStrict: pacedRun(roundsStrict),
  roundsStandby: pacedRun(roundsStandby),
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
  workers,
  speed,
  speedElsewhere,
  cores,
  tour: tourCompact,
};

fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
fs.writeFileSync(OUT_FILE, JSON.stringify(bundle, null, 2));
console.log(`Exported live evidence bundle -> ${OUT_FILE} (${(fs.statSync(OUT_FILE).size / 1024).toFixed(1)} KB)`);
