import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { rows, type Side } from "../../../live/safeguards.js";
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
    ["gates", "gates"],
    ["inside", "inside"],
    ["past", "past"],
    ["heal", "heal"],
  ] as const)("%s has the verdict of %s.json", (key, name) => {
    expect(LIVE_EVIDENCE[key].verdict).toEqual(recorded(name).verdict);
  });

  it("holds every loss at full load and of a worker, every fault, and every measured speed", () => {
    expect(LIVE_EVIDENCE.fullStrict.rounds).toEqual(recorded("full-strict").rounds);
    expect(LIVE_EVIDENCE.workers.rounds).toEqual(recorded("workers").rounds);
    expect(LIVE_EVIDENCE.gates.rounds).toEqual(recorded("gates").rounds);
    expect(LIVE_EVIDENCE.inside.rounds).toEqual(recorded("inside").rounds);
    expect(LIVE_EVIDENCE.past.rounds).toEqual(recorded("past").rounds);
    expect(LIVE_EVIDENCE.heal.rounds).toEqual(recorded("heal").rounds);
    expect(LIVE_EVIDENCE.faults.results).toEqual(recorded("faults").results);
    expect(LIVE_EVIDENCE.software.results).toEqual(recorded("software").results);
    expect(LIVE_EVIDENCE.speed.rows).toEqual(recorded("speed").rows);
    expect(LIVE_EVIDENCE.speedElsewhere.rows).toEqual(recorded("speed-elsewhere").rows);
    expect(LIVE_EVIDENCE.cores.rows).toEqual(recorded("cores").rows);
  });

  it.each([
    ["roundsStrict", "rounds-strict"],
    ["roundsStandby", "rounds-strict-standby"],
    ["roundsQueued", "rounds-queued"],
    ["fullQueued", "full-queued"],
  ] as const)("%s has the verdict of %s.json, and its shortest and longest loss", (key, name) => {
    const { run, rounds, verdict } = recorded(name);
    const back = rounds.map((r) => r.back_ms);
    expect(LIVE_EVIDENCE[key]).toMatchObject({ run, verdict, min_back_ms: Math.min(...back), max_back_ms: Math.max(...back) });
  });

  it("lists every recorded run that has a count of writes, with its own figures", () => {
    const names = fs.readdirSync(new URL("../../../evidence/live/", import.meta.url)).filter((f) => /^[a-z-]+\.json$/.test(f)).map((f) => f.slice(0, -5));
    const counted = names.filter((name) => (recorded(name).verdict as { acknowledged_writes?: number } | undefined)?.acknowledged_writes !== undefined);
    expect(LIVE_EVIDENCE.runs.map((r) => r.name).sort()).toEqual(counted.sort());
    for (const line of LIVE_EVIDENCE.runs) {
      const { run, verdict } = recorded(line.name);
      const v = verdict as Record<string, number | null>;
      expect(line).toMatchObject({ run, writes: v.acknowledged_writes, doubled: v.doubled, longest_wait_s: v.longest_wait_s });
      expect(line.lost).toBe(v.lost! > 0 ? v.lost : v.forgotten);
      expect(line.broken).toBe(v.broken! + v.breaks!);
      if (line.name !== "plain") expect([line.lost, line.doubled]).toEqual([line.name === "long-free" ? null : 0, 0]);
    }
  });

  it("says of each safeguard what the run without it and the run with it showed", () => {
    const shown = LIVE_EVIDENCE.safeguards.rows.map((r) => [r.name, r.without, r.with]);
    expect(shown).toEqual(rows(recorded("controls").results as Side[]).map(([name, , , without, kept]) => [name, without, kept]));
    expect(shown.length).toBeGreaterThan(0);
  });

  it("says under each safeguard what came of it without that, and with it", () => {
    const { rows } = LIVE_EVIDENCE.safeguards;
    expect(rows).toHaveLength(4);
    for (const { with: kept } of rows) expect(kept).toMatch(/nobody was told anything wrong$/);
    expect(rows.filter(({ without }) => /gone|in the hands of someone else/.test(without))).toHaveLength(2);
  });
});
