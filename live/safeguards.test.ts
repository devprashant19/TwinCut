import fs from "node:fs";
import { describe, expect, it } from "vitest";
import type { Verdict } from "./cloud.js";
import { fault, outcome, rows, SAFEGUARDS, type Loss, type Side } from "./safeguards.js";

const right: Verdict = { ok: true, lost: 0, forgotten: 0, doubled: 0, broken: 0, breaks: 0, acknowledged_writes: 1, connections: 1, longest_wait_s: 1, wrong: {} };
const back: Loss = { how: "reset", why: "the machine does not answer", noticed_ms: 510, back_ms: 1200, point_age_ms: 900 };
const gone: Loss = { how: "reset", why: "the machine does not answer", noticed_ms: 510 };
const side = (patch: string, on: boolean, losses: Loss[], verdict: Partial<Verdict> = {}): Side => ({ name: patch, patch, on, asked_for: 2, losses, refusals: losses.filter((l) => l.back_ms === undefined && l.why).length, verdict: { ...right, ok: Object.keys(verdict).length === 0, ...verdict } });
const guard = (patch: string) => SAFEGUARDS.find((s) => s.patch === patch)!;

describe("the safeguards", () => {
  it("each have a patch that takes them out", () => {
    for (const { patch } of SAFEGUARDS) expect(fs.existsSync(new URL(`../gate/tests/broken/${patch}.patch`, import.meta.url)), patch).toBe(true);
  });

  it("are told by what clients were told, and by who never heard anything", () => {
    expect(outcome(side("let-two-in", true, [back, back]))).toBe("Back from 2 of 2 after 1.2 s at most, nobody was told anything wrong");
    expect(outcome(side("let-two-in", false, [back, gone], { broken: 8, forgotten: null }))).toBe("Back from 1 of 2 after 1.2 s at most, 1 copy refused, 8 clients left without an answer, nobody was told anything wrong");
    expect(outcome(side("believe-any-kernel", false, [{ how: "reset" }], { broken: 8, breaks: 8, forgotten: 1234 }))).toBe("1 of 1 not noticed, **8 connections broken**, **1,234 writes gone**");
    expect(outcome(side("compare-nothing", false, [back], { doubled: 2, wrong: { ticket: 31, list: 1 } }))).toBe("Back from 1 of 1 after 1.2 s at most, **2 numbers given to two clients**, **31 tickets in the hands of someone else**, **1 other wrong answers**");
  });

  it("have to be missed when they are not there, and to hold when they are", () => {
    const turns = guard("let-two-in");
    expect(fault(turns, side("let-two-in", false, [gone], { broken: 8 }))).toBeUndefined();
    expect(fault(turns, side("let-two-in", false, [back, back]))).toBe("nobody missed it");
    expect(fault(turns, { ...side("let-two-in", false, [back, back]), refusals: 2 }), "good copies were refused").toBeUndefined();
    expect(fault(turns, side("let-two-in", true, [back, back]))).toBeUndefined();
    expect(fault(turns, side("let-two-in", true, [back, gone], { broken: 8 }))).toContain("Back from 1 of 2");
    const compared = guard("compare-nothing");
    expect(fault(compared, side("compare-nothing", true, [gone], { broken: 8 })), "a race may be refused").toBeUndefined();
    expect(fault(compared, side("compare-nothing", true, [back], { wrong: { ticket: 1 } }))).toContain("someone else");
    const kernel = guard("believe-any-kernel");
    expect(fault(kernel, side("believe-any-kernel", true, [back, back]))).toBe("no loss was noticed by the kernel's numbers");
    expect(fault(kernel, side("believe-any-kernel", true, [back, { ...back, why: "the machine started again and knows nothing of its connections" }]))).toBeUndefined();
  });

  it("make a row each, once both sides are there", () => {
    const both = [side("let-two-in", false, [gone], { broken: 8 }), side("let-two-in", true, [back, back])];
    expect(rows(both)).toEqual([["One request is in the machine at a time", "reset", outcome(both[0]!), outcome(both[1]!)]]);
    expect(rows(both.slice(1))).toEqual([]);
  });
});
