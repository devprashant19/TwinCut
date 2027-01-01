import { randomUUID } from "node:crypto";
import type { Client, OciMachine, OciPoint } from "virtax";
import { FOR, Gate, HOME, metBy, SCENE_FOR, takenAt, type Kept } from "./gate.js";
import { place } from "./place.js";
import { removeMachine, Seat, sweepDisks } from "./seat.js";

/** The gate is asked to hold the points for so long. It is asked again while they are needed. */
const HELD_S = 60;

/** How long the gate may take to read its log. It is in no hurry with that: the machine comes first. */
const READ_S = 120;

/** A replay is as fast as the machine can go, unless it needs the time that it took. */
const PLAY_S = 600;

/** Which moment is meant. A place is where something came in, as the gate's log counts. */
export type Moment = { readonly before: string } | { readonly at: number } | { readonly ago: number } | "now";

/** Something that came in: a client's request or a piece of one, or what a service answered. */
export interface Input {
  readonly place: number;
  readonly when: Date;
  readonly connection: number;
  readonly from: "client" | "service";
  readonly port: number;
  /** The first of it. What is not plain text is written as in a C string. */
  readonly text: string;
}

/** The machine as it was at a moment of the past: alone on a network of its own, with its connections open. */
export interface Scene {
  readonly machine: OciMachine;
  readonly point: string;
  /** What came in next, and this one has not heard of. */
  readonly next: Input | undefined;
  readonly played: { readonly connections: number; readonly fed_again: number; readonly compared: number; readonly excused: number; readonly probe_ms: number; readonly replay_ms: number };
  readonly took: Readonly<Record<string, number>>;
  close(): Promise<void>;
}

/** A piece of the log, for a copy from this point. */
interface Slice {
  readonly point: string;
  readonly next: Input | undefined;
  readonly log: Uint8Array;
}

interface Told {
  readonly lsn: number;
  readonly at: number;
  readonly connection: number;
  readonly from: "client" | "service";
  readonly port: number;
  readonly text: string;
}

export interface Looked {
  readonly good: boolean;
  /** What it had not heard of yet, if there was anything. */
  readonly next: Input | undefined;
  /** How many inputs it may still be. */
  readonly left: number;
  readonly took: number;
}

export interface Found {
  /** Before it all was well, and after it no more. */
  readonly culprit: Input;
  readonly inputs: number;
  readonly looks: number;
}

export interface BisectOptions {
  /** How many machines look at once. */
  readonly beside?: number;
  readonly tell?: (looked: Looked) => void;
}

/** What a copy of one point is like once it has heard everything that came in until now. */
export interface Lived {
  readonly point: string;
  readonly taken: Date;
  /** What was seen in it. If there is none, it was refused: it says something else than clients were told. */
  readonly print?: string;
  readonly refused?: string;
  readonly took: number;
}

export interface Audit {
  readonly points: number;
  readonly looks: number;
  /**
   * The machine was changed by something that did not come in through the gate, between these two points. The first is
   * the newest one without it. If that one was refused, clients were told of the change already. It may have been taken
   * while somebody was at it, with a command in memory that was not done yet. So `from`, where to go back to, is the
   * point before that one, if there is one.
   */
  readonly changed?: { readonly clean: Lived; readonly since: Lived; readonly from: string };
}

export interface AuditOptions {
  /** How many machines look at once. */
  readonly beside?: number;
  readonly tell?: (lived: Lived) => void;
}

/**
 * The past of a machine that is kept, for as long as the gate's log and a point reach back. Any moment of it can be
 * lived again in a machine of its own, while the one that is kept goes on and hears nothing of it.
 */
export class Past {
  private log = `${HOME}/log`;
  private frozen = false;
  private readonly beat: NodeJS.Timeout;
  private readonly held = new Set<string>();

  private constructor(
    private readonly client: Client,
    private readonly gate: Gate,
    private readonly kept: Kept,
    private readonly words: readonly string[],
    /** What the gate's clock says, less what the one here does. */
    private readonly ahead: number,
    private readonly signal: AbortSignal | undefined,
  ) {
    this.beat = setInterval(() => {
      void this.pin(this.held).catch(() => undefined);
      // It is still wanted.
      if (this.frozen) void this.client.machine.exec(this.gate.machine, ["touch", this.log]).catch(() => undefined);
    }, (HELD_S * 1000) / 4);
    this.beat.unref();
  }

  /** Once `signal` says so, no more machines are made, and whoever looks hears of it when those that are there are gone. */
  static async of(client: Client, name: string, signal?: AbortSignal): Promise<Past> {
    const gate = await Gate.find(client, name);
    if (!gate) throw new Error(`${name} has no gate`);
    const [{ now }, kept, words] = await Promise.all([gate.up(), gate.kept(), gate.words()]);
    await tidy(client, gate, 2 * (HELD_S / 60));
    const past = new Past(client, gate, kept, words, now - Date.now(), signal);
    await past.hold();
    return past;
  }

  /** The points stay where they are until `close`, however many newer ones there are. */
  private async hold(): Promise<void> {
    const { points } = await this.gate.status();
    await this.pin(points.filter((p) => p.ready).map((p) => p.name));
  }

  private async pin(names: Iterable<string>): Promise<void> {
    for (const name of names) {
      // One that is just being given up is none to start from.
      if (await this.gate.command("pin", name, String(HELD_S)).then(() => true, () => false)) this.held.add(name);
    }
  }

  async close(): Promise<void> {
    clearInterval(this.beat);
    for (const name of this.held) await this.gate.command("pin", name, "0").catch(() => undefined);
    this.held.clear();
    if (this.frozen) await this.client.machine.fs.remove(this.gate.machine, this.log).catch(() => undefined);
  }

  /** From here on the past ends at this moment. */
  private async freeze(): Promise<void> {
    if (this.frozen) return;
    const to = `${HOME}/past-${randomUUID().slice(0, 8)}`;
    const { code, errors } = await this.client.machine.exec(this.gate.machine, ["cp", this.log, to], { timeout: 60 });
    if (code !== 0) throw new Error(`the log cannot be copied: ${Buffer.from(errors).toString().trim()}`);
    [this.log, this.frozen] = [to, true];
    // A point may have been taken since the others were held.
    await this.hold();
  }

  private input(told: Told | null | undefined): Input | undefined {
    if (!told) return undefined;
    const { lsn, at, connection, from, port, text } = told;
    return { place: lsn, when: new Date(at - this.ahead), connection, from, port, text };
  }

  /** Lives everything again up to that moment, in a machine of its own. */
  async open(moment: Moment): Promise<Scene> {
    const began = performance.now();
    return this.live(await this.slice(moment), began);
  }

  private async live(slice: Slice, began = performance.now()): Promise<Scene> {
    try {
      return await this.play(slice, false, began);
    } catch (error) {
      if (!(error instanceof Refused)) throw error;
      // It may be one that does something else when it has less time for it.
      return this.play(slice, true, began);
    }
  }

  private async play({ point: from, next, log }: Slice, paced: boolean, began: number): Promise<Scene> {
    const took: Record<string, number> = {};
    const lap = (step: string) => void (took[step] = Math.round(performance.now() - began));
    const { name } = this.kept;
    const id = randomUUID().slice(0, 8);
    const labels = { [SCENE_FOR]: name, [`${SCENE_FOR}-id`]: id };
    lap("sliced");
    const points = (await this.client.point.list({ labels: { [FOR]: name } })) as OciPoint[];
    const point = points.find((p) => p.name === from);
    if (!point) throw new Error(`${from} is not there any more`);
    // What was asked for may be there although no answer came. So this goes by what the cluster has.
    const close = async () => void (await patiently(() => clear(this.client, { [`${SCENE_FOR}-id`]: id })));
    const go = () => this.signal?.throwIfAborted();
    try {
      go();
      // Nobody else is on that network, and nothing gets out of it. So whatever it does there is done to nobody.
      const network = (await this.client.network.create({ name: `${name}-scene-${id}`, labels })).id;
      const seat = new Seat(this.client, { ...this.kept, network, egress: false });
      const [copies, live] = await Promise.all([seat.copies(point, labels), new Seat(this.client, this.kept).taken()]);
      lap("copied");
      go();
      const wish = { needs: point.needs, memory: point.shape.memory, apart: live?.on ? [live.on] : [] };
      const machine = await seat.startScene(copies, (full) => place(this.client, { ...wish, full }), { name: `${name}-scene-${id}`, labels });
      lap("started");
      go();
      const program = await this.gate.lend(machine);
      const [root, there] = [{ user: "root" }, `${HOME}/scene`];
      await this.client.machine.fs.write(machine, there, log, root);
      const words = [program, "run", ...this.words, "--log", there, "--inside", from, ...metBy(this.kept), ...(paced ? ["--paced"] : [])];
      const { code, output, errors } = await this.client.machine.exec(machine, words, { ...root, timeout: PLAY_S });
      if (code !== 0) throw new Refused(Buffer.from(errors).toString().trim());
      await this.client.machine.fs.remove(machine, there, root);
      lap("played");
      go();
      return { machine, point: from, next, played: JSON.parse(Buffer.from(output).toString()) as Scene["played"], took, close };
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }

  /** What a copy has to hear to live up to that moment, and the point that it starts from. */
  private async slice(moment: Moment, start?: string): Promise<Slice> {
    const to = `${HOME}/slice-${randomUUID().slice(0, 8)}`;
    const which =
      moment === "now" ? []
      : "before" in moment ? ["--before", Buffer.from(moment.before).toString("hex")]
      : "at" in moment ? ["--at", String(moment.at)]
      : ["--since", String(Math.max(0, Math.round(Date.now() + this.ahead - moment.ago)))];
    const { point, next } = await this.gate.ask<{ point: string; next: Told | null }>(["slice", "--log", this.log, "--to", to, ...which, ...(start ? ["--from", start] : [])], READ_S);
    if (!this.frozen) await this.pin([point]);
    return { point, next: this.input(next), log: await this.fetch(to) };
  }

  private async fetch(file: string): Promise<Uint8Array> {
    const { fs } = this.client.machine;
    const bytes = await fs.read(this.gate.machine, file);
    await fs.remove(this.gate.machine, file);
    return bytes;
  }

  /** What so many copies need that live up to one input each, spread evenly over all that came in between two places. */
  private async between(after: number, below: number | undefined, pick: number): Promise<{ count: number; first: Input | undefined; slices: readonly Slice[] }> {
    const to = `${HOME}/slice-${randomUUID().slice(0, 8)}-`;
    const words = ["inputs", "--log", this.log, "--after", String(after), ...(below === undefined ? [] : ["--below", String(below)]), "--pick", String(pick), "--to", to];
    const { count, first, inputs, points } = await this.gate.ask<{ count: number; first: Told | null; inputs: readonly Told[]; points: readonly string[] }>(words, READ_S);
    const slices = inputs.map(async (told, i) => ({ point: points[i]!, next: this.input(told), log: await this.fetch(`${to}${i}`) }));
    return { count, first: this.input(first), slices: await Promise.all(slices) };
  }

  /**
   * Looks for what nobody asked for. All that came in went through the gate, so copies of an old point and of a new one
   * are alike once both have heard all of it. Where they are not, somebody changed the machine from inside after the old
   * point was taken and before the new one was, and looking at those between says when. `print` says what matters in a
   * copy. Without a difference in that, one that is refused tells of a change as well.
   */
  async audit(print: (scene: Scene) => Promise<string>, { beside = 3, tell = () => undefined }: AuditOptions = {}): Promise<Audit> {
    // Only those that are ready by now are in the log that is looked at.
    const { points } = await this.gate.status();
    await this.freeze();
    const names = points.filter((p) => p.ready && this.held.has(p.name)).map((p) => p.name);
    if (names.length < 2) throw new Error("there is nothing to compare: it takes two points");
    let looks = 0;
    const live = async (i: number): Promise<Lived & { i: number }> => {
      const point = names[i]!;
      const began = performance.now();
      const said = await this.live(await this.slice("now", point)).then(
        async (scene) => ({ print: await print(scene).finally(() => scene.close()) }),
        (error: unknown) => {
          if (!(error instanceof Refused)) throw error;
          return { refused: error.message };
        },
      );
      looks++;
      const lived = { point, taken: new Date(takenAt(point)), ...said, took: Math.round(performance.now() - began) };
      tell(lived);
      return { ...lived, i };
    };
    const [oldest, newest] = await together([live(0), live(names.length - 1)]);
    if (newest.refused) throw new Error(`not even a copy of the newest point does what the machine did: ${newest.refused}`);
    const alike = (one: Lived) => one.print === oldest.print;
    if (alike(newest)) return { points: names.length, looks };
    let [clean, since] = [oldest, newest];
    while (since.i - clean.i > 1) {
      const [from, far] = [clean.i, since.i - clean.i];
      const some = Math.min(beside, far - 1);
      const seen = await together(Array.from({ length: some }, (_, k) => live(from + Math.floor(((k + 1) * far) / (some + 1)))));
      const first = seen.findIndex((one) => !alike(one));
      if (first >= 0) since = seen[first]!;
      clean = (first < 0 ? seen.at(-1) : seen[first - 1]) ?? clean;
    }
    return { points: names.length, looks, changed: { clean, since, from: names[Math.max(0, clean.i - 1)]! } };
  }

  /**
   * Finds what broke something: the one input before which `check` finds all well, and after which it does not. Each
   * look is at a machine of its own that lived up to one moment, and several look at once.
   */
  async bisect(check: (scene: Scene) => Promise<boolean>, { beside = 3, tell = () => undefined }: BisectOptions = {}): Promise<Found> {
    await this.freeze();
    let looks = 0;
    const look = async (slice: Slice) => {
      const began = performance.now();
      const scene = await this.live(slice);
      looks++;
      try {
        return { good: await check(scene), took: Math.round(performance.now() - began) };
      } finally {
        await scene.close();
      }
    };
    const { count: all, first: oldest } = await this.between(0, undefined, 0);
    if (!oldest) throw new Error("nothing came in since the oldest point");
    const [first, last] = await together([this.slice({ at: oldest.place }).then(look), this.slice("now").then(look)]);
    tell({ ...first, next: oldest, left: all });
    tell({ ...last, next: undefined, left: all });
    if (!first.good) throw new Error("it was so already at the oldest point: the log does not reach back to where it began");
    if (last.good) throw new Error("all is well now, so nothing broke it");
    // A look at a place is right before what came in there. `good` came in last where all was well: it may be the one.
    let good = oldest;
    let bad: Input | undefined;
    for (;;) {
      const { count, slices } = await this.between(good.place, bad?.place, beside);
      if (count === 0) return { culprit: good, inputs: all, looks };
      const seen = await together(slices.map(async (slice) => ({ input: slice.next!, ...(await look(slice)) })));
      for (const { input, good: well, took } of seen) tell({ good: well, took, next: input, left: count + 1 });
      const broken = seen.findIndex((s) => !s.good);
      if (broken >= 0) bad = seen[broken]!.input;
      const before = broken < 0 ? seen.at(-1) : seen[broken - 1];
      if (before) good = before.input;
    }
  }
}

class Refused extends Error {}

/** All of them, or what was wrong with the first that failed. By then each one has ended and has taken away what it made. */
async function together<T extends readonly unknown[] | []>(looks: T): Promise<{ -readonly [I in keyof T]: Awaited<T[I]> }> {
  await Promise.allSettled(looks);
  return Promise.all(looks);
}

/** The cluster may be away for a moment, and nobody comes after this one to clean up. */
async function patiently<T>(work: () => Promise<T>): Promise<T> {
  for (let left = 5; ; left--) {
    try {
      return await work();
    } catch (error) {
      if (left === 0) throw error;
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
}

/** Removes the copies of the log from the gate's disk that somebody left there who was ended in the middle of it. */
async function tidy(client: Client, gate: Gate, minutes = 0): Promise<void> {
  const old = minutes > 0 ? ["-mmin", `+${minutes}`] : [];
  await client.machine.exec(gate.machine, ["find", HOME, "-maxdepth", "1", "(", "-name", "past-*", "-o", "-name", "slice-*", ")", ...old, "-exec", "rm", "-f", "{}", "+"], { timeout: 20 }).catch(() => undefined);
}

/** Takes away every machine that shows the past of this one, and what it takes to make them. */
export async function closeScenes(client: Client, name: string): Promise<number> {
  const gate = await Gate.find(client, name);
  if (gate) await tidy(client, gate);
  return clear(client, { [SCENE_FOR]: name });
}

async function clear(client: Client, labels: Readonly<Record<string, string>>): Promise<number> {
  const machines = await client.machine.list({ labels });
  for (const { id } of machines) await removeMachine(client, id, "all");
  await sweepDisks(client, labels);
  for (const network of await client.network.list({ labels })) await client.network.remove(network);
  return machines.length;
}
