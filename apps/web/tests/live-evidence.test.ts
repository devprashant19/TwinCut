import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { LIVE_EVIDENCE } from "../src/data/live-evidence.js";

const file = (name: string) => new URL(`../../../evidence/live/${name}.json`, import.meta.url);

const recorded = (name: string) =>
  JSON.parse(fs.readFileSync(file(name), "utf8")) as {
    run: string;
    rounds: { back_ms: number }[];
    verdict: unknown;
    results: unknown;
    rows: unknown;
  };

describe("the figures on the site are those of the recorded runs", () => {
  it.each([
    ["fullStrict", "full-strict"],
    ["longStrict", "long-strict"],
    ["longFree", "long-free"],
    ["plain", "plain"],
    ["pgStrict", "postgres-strict"],
    ["pgFree", "postgres-free"],
    ["orders", "orders"],
    ["over", "over"],
    ["rewind", "rewind"],
    ["workers", "workers"],
  ] as const)("%s has the verdict of %s.json", (key, name) => {
    expect(LIVE_EVIDENCE[key].verdict).toEqual(recorded(name).verdict);
  });

  it("holds every loss at full load and of a worker, every fault, and every measured speed", () => {
    expect(LIVE_EVIDENCE.fullStrict.rounds).toEqual(recorded("full-strict").rounds);
    expect(LIVE_EVIDENCE.workers.rounds).toEqual(recorded("workers").rounds);
    expect(LIVE_EVIDENCE.faults.results).toEqual(recorded("faults").results);
    expect(LIVE_EVIDENCE.speed.rows).toEqual(recorded("speed").rows);
    expect(LIVE_EVIDENCE.speedElsewhere.rows).toEqual(recorded("speed-elsewhere").rows);
    expect(LIVE_EVIDENCE.cores.rows).toEqual(recorded("cores").rows);
  });

  it.each([
    ["roundsStrict", "rounds-strict"],
    ["roundsStandby", "rounds-strict-standby"],
  ] as const)("%s has the verdict of %s.json, and its shortest and longest loss", (key, name) => {
    const { run, rounds, verdict } = recorded(name);
    const back = rounds.map((r) => r.back_ms);
    expect(LIVE_EVIDENCE[key]).toMatchObject({ run, verdict, min_back_ms: Math.min(...back), max_back_ms: Math.max(...back) });
  });
});
