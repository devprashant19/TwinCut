/**
 * What a run leaves behind: its figures, all that its clients wrote down, on what it ran, and what went wrong on the
 * way. `python3 proof/check.py evidence/live/` judges it again, without a cluster.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import type { KeeperEvent } from "@twincut/keeper";

const root = new URL("../", import.meta.url);
const GATE = new URL("gate/target/release/twincut-gate", root);

/** Of the packed histories so far, the longest one has 3 MB. */
const KEPT = 8 * 2 ** 20;

/** A history that gets a file of its own when the evidence is saved. */
export class History {
  constructor(readonly bytes: Uint8Array) {}

  /** `format` tells check.py how to judge it. */
  static of(format: string, content: object): History {
    return new History(gzipSync(JSON.stringify({ format, ...content }), { level: 9 }));
  }
}

const known: { virtax?: string | undefined; build?: string | undefined; guest?: string | undefined } = {};
/** Keeps what only the cluster can say of itself. */
export const learn = ({ virtax = known.virtax, build = known.build, guest = known.guest }: typeof known): void => void Object.assign(known, { virtax, build, guest });

const setbacks: object[] = [];
/** Keeps each loss with its reason, and each point and copy that was not to be had. */
export function note(machine: string, event: KeeperEvent): void {
  if (!["protected", "stepped-in", "point", "recovered"].includes(event.what)) setbacks.push({ machine, ...event });
}

/**
 * Why a run fails in which nobody was told anything wrong, if it does: with strict turns the newest point always brings
 * the machine back, and a client waits for an answer no longer than `limit` seconds.
 */
export function tooMuch({ turns, refused, longest, limit }: { turns: string; refused: number; longest: number; limit: number }): string | undefined {
  if (turns === "strict" && refused > 0) return `${refused} point${refused > 1 ? "s were" : " was"} refused before one brought the machine back, and with strict turns none may be`;
  if (longest > limit) return `a client waited ${longest.toFixed(2)} s for an answer, and ${limit} s are the limit here`;
  return undefined;
}

const digest = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

function about(): object {
  const git = (...words: string[]) => execFileSync("git", words, { cwd: fileURLToPath(root), encoding: "utf8" }).trim();
  return {
    date: new Date().toISOString(),
    run: process.env.GITHUB_RUN_ID ? `${process.env.GITHUB_RUN_ID}.${process.env.GITHUB_RUN_ATTEMPT ?? 1}` : `local.${process.pid}`,
    virtax: known.virtax ?? null,
    build: known.build ?? null,
    gate: { commit: git("rev-parse", "HEAD"), changed: git("status", "--porcelain", "gate/src", "gate/Cargo.toml", "gate/Cargo.lock") !== "", sha256: fs.existsSync(GATE) ? digest(fs.readFileSync(GATE)) : null },
    kernel: os.release(),
    kernel_in_the_machine: known.guest ?? null,
    processor: os.cpus()[0]?.model ?? null,
    processors: os.cpus().length,
    memory_mib: Math.round(os.totalmem() / 2 ** 20),
  };
}

/**
 * Saves what a run showed, and each `History` in it beside that, or why there is none. A run that failed is evidence too.
 * It gets a name of its own, so that it takes no other one's place.
 */
export function save(name: string, evidence: object, failed?: unknown, dir = new URL("evidence/live/", root)): void {
  fs.mkdirSync(dir, { recursive: true });
  const on = about();
  const file = failed === undefined ? name : `${name}-failed-${(on as { run: string }).run}`;
  let histories = 0;
  const apart = (_: string, value: unknown): unknown => {
    if (!(value instanceof History)) return value;
    if (value.bytes.length > KEPT) return { none: `it has ${(value.bytes.length / 2 ** 20).toFixed(1)} MB even when it is packed, and up to ${KEPT / 2 ** 20} are kept` };
    const its = `${file}${histories++ ? `-${histories}` : ""}.history.json.gz`;
    fs.writeFileSync(new URL(its, dir), value.bytes);
    return { file: its, sha256: digest(value.bytes) };
  };
  const run = process.env.GITHUB_RUN_ID ? { run: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`, commit: process.env.GITHUB_SHA } : {};
  const why = failed === undefined ? {} : { failed: failed instanceof Error ? failed.message : String(failed) };
  fs.writeFileSync(new URL(`${file}.json`, dir), JSON.stringify({ ...run, about: on, ...why, ...evidence, setbacks }, apart, 2) + "\n");
}
