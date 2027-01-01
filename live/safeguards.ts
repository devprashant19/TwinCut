/**
 * The safeguards that live/controls.ts takes out of the gate one at a time, and what the same losses did to the
 * clients with and without each of them.
 */
import type { Verdict } from "./cloud.js";

export interface Safeguard {
  readonly name: string;
  /** The patch in gate/tests/broken that takes it out. No gate that is shipped can do that. */
  readonly patch: string;
  /** A server with a thread for each client, where Redis would serve almost always in the same order. */
  readonly threads?: true;
  readonly turns: "strict" | "free";
  /** The gate stands still while the machine starts again. So it hears of no silence, and only the numbers of the new kernel can tell. */
  readonly still?: true;
}

export const SAFEGUARDS: readonly Safeguard[] = [
  { name: "The gate knows the machine's kernel by its sequence numbers", patch: "believe-any-kernel", turns: "strict", still: true },
  { name: "The copy's kernel is asked how far each connection is", patch: "trust-the-log", turns: "strict" },
  { name: "One request is in the machine at a time", patch: "let-two-in", threads: true, turns: "strict" },
  { name: "What a copy says is compared with what the machine said", patch: "compare-nothing", threads: true, turns: "free" },
];

export interface Loss {
  readonly how: string;
  /** Why the gate called the machine lost. Nothing if it did not. */
  readonly why?: string;
  readonly noticed_ms?: number;
  /** Nothing if it never came back. */
  readonly back_ms?: number;
  readonly point_age_ms?: number;
}

/** One safeguard, there or taken out. */
export interface Side {
  readonly name: string;
  readonly patch: string;
  readonly on: boolean;
  readonly asked_for: number;
  readonly losses: readonly Loss[];
  /** How many copies were refused, and what the first one was refused for. */
  readonly refusals: number;
  readonly refused?: string;
  readonly verdict: Verdict;
}

const back = (side: Side) => side.losses.filter((l) => l.back_ms !== undefined).length;

/** What clients were told that is not so, each with how often. */
function untrue({ verdict: v }: Side): [number, string][] {
  const { ticket = 0, ...other } = v.wrong;
  const all: [number, string][] = [
    [v.breaks, "connections broken"],
    [(v.forgotten ?? 0) + v.lost, "writes gone"],
    [v.doubled, "numbers given to two clients"],
    [ticket, "tickets in the hands of someone else"],
    [Object.values(other).reduce((a, b) => a + b, 0), "other wrong answers"],
  ];
  return all.filter(([n]) => n > 0);
}

export function outcome(side: Side): string {
  const missed = side.losses.filter((l) => l.why === undefined).length;
  const waited = Math.max(...side.losses.map((l) => l.back_ms ?? 0));
  const said = [missed > 0 ? `${missed} of ${side.losses.length} not noticed` : `Back from ${back(side)} of ${side.losses.length}${waited > 0 ? ` after ${(waited / 1000).toFixed(1)} s at most` : ""}`, ...untrue(side).map(([n, what]) => `**${n.toLocaleString("en-US")} ${what}**`)];
  if (side.refusals > 0) said.push(`${side.refusals} ${side.refusals > 1 ? "copies" : "copy"} refused`);
  const waiting = side.verdict.broken - side.verdict.breaks;
  if (waiting > 0) said.push(`${waiting} clients left without an answer`);
  if (untrue(side).length === 0) said.push("nobody was told anything wrong");
  return said.join(", ");
}

/**
 * What is not as it should be with a side, if anything. A safeguard that nobody misses is not shown to be needed. It is
 * missed as well when another one stands in for it, and copies are refused that were good.
 */
export function fault(guard: Safeguard, side: Side): string | undefined {
  if (!side.on) return side.verdict.ok && side.refusals === 0 ? "nobody missed it" : undefined;
  if (untrue(side).length > 0) return outcome(side);
  if (guard.still && !side.losses.some((l) => l.why?.includes("started again"))) return "no loss was noticed by the kernel's numbers";
  // Where requests race, a copy may be refused. That is what the comparison is for.
  if (guard.turns === "strict" && !(side.verdict.ok && back(side) === side.asked_for)) return outcome(side);
  return undefined;
}

/** A row for each safeguard: what it is, the losses, and what they did without it and with it. */
export function rows(sides: readonly Side[]): string[][] {
  return SAFEGUARDS.flatMap((guard) => {
    const [without, with_] = [false, true].map((on) => sides.find((s) => s.patch === guard.patch && s.on === on));
    if (!without || !with_) return [];
    return [[guard.name, [...new Set(with_.losses.concat(without.losses).map((l) => l.how))].join(", "), outcome(without), outcome(with_)]];
  });
}
