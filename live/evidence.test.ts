import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { History, learn, note, save } from "./evidence.js";

const python = (...words: string[]) => execFileSync("python3", words.map((w) => (w.endsWith(".py") ? fileURLToPath(new URL(`../proof/${w}`, import.meta.url)) : w)), { encoding: "utf8" });

describe("the evidence of a run", () => {
  let dir: string;
  const read = (name: string) => JSON.parse(fs.readFileSync(path.join(dir, name), "utf8"));
  beforeEach(() => void (dir = fs.mkdtempSync(path.join(os.tmpdir(), "evidence-"))));
  afterEach(() => fs.rmSync(dir, { recursive: true }));

  it("has the whole history beside the verdict, and check.py comes to the same one from it", () => {
    const lines = [{ client: 0, n: 1, ask: ["INCR", "total"], answer: 1, asked: 1798744011.567876, told: 1798744011.568027 }, { client: 0, end: "whole", rounds: 1 }, { final: 1 }, { answers: 1, seconds: 1.5 }];
    const [plain, packed] = [path.join(dir, "history.jsonl"), path.join(dir, "packed.gz")];
    fs.writeFileSync(plain, lines.map((l) => JSON.stringify(l) + "\n").join(""));
    const verdict = JSON.parse(python("check.py", plain));
    python("history.py", "pack", plain, packed);
    learn({ virtax: "1.2.3", build: "d1c2", guest: "6.1" });
    const history = new History(fs.readFileSync(packed));
    save("rounds", { verdict, history }, undefined, pathToFileURL(dir + "/"));
    save("faults", { results: [{ fault: "one", verdict, history }, { fault: "two", verdict, history }] }, undefined, pathToFileURL(dir + "/"));

    expect(read("rounds.json").history.file).toBe("rounds.history.json.gz");
    expect(read("faults.json").results.map((r: { history: { file: string } }) => r.history.file)).toEqual(["faults.history.json.gz", "faults-2.history.json.gz"]);
    expect(read("rounds.json").about).toMatchObject({ virtax: "1.2.3", build: "d1c2", kernel: os.release(), kernel_in_the_machine: "6.1", gate: { commit: expect.stringMatching(/^[0-9a-f]{40}$/) } });
    const said = python("check.py", dir);
    expect(said).toContain("3 verdicts are what their histories show, 0 are not. 0 have no history");
    expect(said).toContain("two: the same again");
  });

  it("keeps what went wrong, and a failed run under a name of its own", () => {
    note("redis", { at: 1, what: "point", point: "p", answered: 1, ready: 2 });
    note("redis", { at: 2, what: "lost", why: "the machine started again and knows nothing of its connections" });
    note("redis", { at: 3, what: "refused", point: "p", paced: false, why: "output byte 7" });
    save("rounds", {}, new Error("no point brought it back"), pathToFileURL(dir + "/"));
    const [file, ...more] = fs.readdirSync(dir);
    expect(more).toEqual([]);
    expect(file).toMatch(/^rounds-failed-.+\.json$/);
    const kept = read(file!);
    expect(kept.failed).toBe("no point brought it back");
    expect(kept.setbacks.map((s: { what: string; why: string }) => [s.what, s.why])).toEqual([["lost", "the machine started again and knows nothing of its connections"], ["refused", "output byte 7"]]);
    expect(python("check.py", dir)).toContain("this run failed: no point brought it back");
  });
});
