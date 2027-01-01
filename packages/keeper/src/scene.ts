import { randomUUID } from "node:crypto";
import type { Client, NetworkId, OciMachine, OciPoint } from "virtax";
import { FOR, Gate, HOME, metBy, SCENE_FOR, type Kept } from "./gate.js";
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
  ) {
    this.beat = setInterval(() => void this.pin(this.held).catch(() => undefined), (HELD_S * 1000) / 4);
    this.beat.unref();
  }

  static async of(client: Client, name: string): Promise<Past> {
    const gate = await Gate.find(client, name);
    if (!gate) throw new Error(`${name} has no gate`);
    const [{ now }, kept, words] = await Promise.all([gate.up(), gate.kept(), gate.words()]);
    const past = new Past(client, gate, kept, words, now - Date.now());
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
    let network: NetworkId | undefined;
    let machine: OciMachine | undefined;
    const close = async () => {
      if (machine) await removeMachine(this.client, machine.id, "all");
      else await sweepDisks(this.client, labels);
      if (network) await this.client.network.remove(network);
    };
    try {
      // Nobody else is on that network, and nothing gets out of it. So whatever it does there is done to nobody.
      network = (await this.client.network.create({ name: `${name}-scene-${id}`, labels })).id;
      const seat = new Seat(this.client, { ...this.kept, network, egress: false });
      const [copies, live] = await Promise.all([seat.copies(point, labels), new Seat(this.client, this.kept).taken()]);
      lap("copied");
      const wish = { needs: point.needs, memory: point.shape.memory, apart: live?.on ? [live.on] : [] };
      machine = await seat.startScene(copies, (full) => place(this.client, { ...wish, full }), { name: `${name}-scene-${id}`, labels });
      lap("started");
      const program = await this.gate.lend(machine);
      const [root, there] = [{ user: "root" }, `${HOME}/scene`];
      await this.client.machine.fs.write(machine, there, log, root);
      const words = [program, "run", ...this.words, "--log", there, "--inside", from, ...metBy(this.kept), ...(paced ? ["--paced"] : [])];
      const { code, output, errors } = await this.client.machine.exec(machine, words, { ...root, timeout: PLAY_S });
      if (code !== 0) throw new Refused(Buffer.from(errors).toString().trim());
      await this.client.machine.fs.remove(machine, there, root);
      lap("played");
      return { machine, point: from, next, played: JSON.parse(Buffer.from(output).toString()) as Scene["played"], took, close };
    } catch (error) {
      await close().catch(() => undefined);
      throw error;
    }
  }

  /** What a copy has to hear to live up to that moment, and the point that it starts from. */
  private async slice(moment: Moment): Promise<Slice> {
    const to = `${HOME}/slice-${randomUUID().slice(0, 8)}`;
    const which =
      moment === "now" ? []
      : "before" in moment ? ["--before", Buffer.from(moment.before).toString("hex")]
      : "at" in moment ? ["--at", String(moment.at)]
      : ["--since", String(Math.max(0, Math.round(Date.now() + this.ahead - moment.ago)))];
    const { point, next } = await this.gate.ask<{ point: string; next: Told | null }>(["slice", "--log", this.log, "--to", to, ...which], READ_S);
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
    const [first, last] = await Promise.all([this.slice({ at: oldest.place }).then(look), this.slice("now").then(look)]);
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
      const seen = await Promise.all(slices.map(async (slice) => ({ input: slice.next!, ...(await look(slice)) })));
      for (const { input, good: well, took } of seen) tell({ good: well, took, next: input, left: count + 1 });
      const broken = seen.findIndex((s) => !s.good);
      if (broken >= 0) bad = seen[broken]!.input;
      const before = broken < 0 ? seen.at(-1) : seen[broken - 1];
      if (before) good = before.input;
    }
  }
}

class Refused extends Error {}

/** Takes away every machine that shows the past of this one. */
export async function closeScenes(client: Client, name: string): Promise<number> {
  const labels = { [SCENE_FOR]: name };
  const machines = await client.machine.list({ labels });
  for (const { id } of machines) await removeMachine(client, id, "all");
  await sweepDisks(client, labels);
  for (const network of await client.network.list({ labels })) await client.network.remove(network);
  return machines.length;
}
