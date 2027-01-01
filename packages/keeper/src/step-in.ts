import type { Client, NodeName, OciMachine, OciPoint } from "virtax";
import { AT, BARE, FOR, Gate, HOME, inside, isMasked, MET, pointName, reason, SEED_FOR, SPARE_FOR, toLabels, WAS, type GateOptions, type Kept } from "./gate.js";
import { forgetGate } from "./mirror.js";
import { place } from "./place.js";
import { makeCopy, passes, removeMachine, Seat, sweepDisks, WORKER_GONE_MS, type Choose, type Copies } from "./seat.js";
import { mask } from "./second.js";

/** The machine goes on by itself after this long, in seconds, if nobody is there any more who would take its place. */
const HALT_S = 60;

/** After this long it is too late to remove it: it might have gone on before it is gone, and said what no copy knows. */
const HALTED_MS = (HALT_S * 1000) / 2;

/** Once its point is there it stays halted for longer than it can take to remove it, twice. */
const LEAVES_S = (3 * WORKER_GONE_MS) / 1000;

/** A copy has only what was left of the first halt. If the machine is not gone after this long, it is given as much as that one. */
const SLOW_MS = 3_000;

/** What a machine says that was halted. */
interface Halted {
  /** The connections that clients have open, each as the gate's program writes it. */
  readonly met: readonly string[];
  /** Those that were just beginning or ending, in the same way. They break, and the gate tells both sides. */
  readonly passing: readonly string[];
  /** Whom the machine itself was connected to. */
  readonly called: readonly string[];
}

export interface SteppedIn {
  readonly gate: Gate;
  readonly kept: Kept;
  /** The machine is a copy from this one now. */
  readonly point: string;
  readonly met: number;
  readonly passing: number;
  readonly called: readonly string[];
  readonly took: Readonly<Record<string, number>>;
  /** How long nobody got an answer, in milliseconds. */
  readonly pause: number;
}

/**
 * Puts a gate in front of a machine that is in use. Its clients keep their connections, and the address.
 *
 * Everything that takes long is made first. Then the machine is halted: no packet goes in or out any more, and it says who
 * is connected. A copy of it as it stands there gets another address, the gate gets the one that the machine had, and
 * asks both sides of each connection how far they are. If any of it fails before the gate knows that, the machine has its
 * address back as it was, and its clients only waited.
 */
export async function stepIn(client: Client, machine: OciMachine, was: Kept, options: GateOptions, memory: number): Promise<SteppedIn> {
  const { name } = was;
  if (isMasked(was)) throw new Error(`${name} has its connections under another address than its own: take its gate away first, and it gets that one back`);
  if (options.services?.length) throw new Error("what the machine asked its services before nobody has written down: a gate that steps in cannot stand between them");
  if (options.address) throw new Error("a gate that steps in has the machine's address, and no other one");
  const took: Record<string, number> = {};
  let began = performance.now();
  const lap = (step: string) => void (took[step] = Math.round(performance.now() - began));
  const way = new Way(client, machine, was);
  try {
    const on = await place(client, { needs: machine.needs, memory, apart: [machine.on] });
    const { kept, next, room } = await Gate.ahead(client, machine, was, options, memory, on);
    await removeMachine(client, room.id, "all");
    took["prepared"] = Math.round(performance.now() - began);

    began = performance.now();
    const { met, passing, called } = await way.halt(options.ports);
    lap("halted");
    const point = pointName(name, 0);
    const all = [...met, ...passing];
    const taken = await way.take(point, kept, all);
    lap("taken");
    const seat = new Seat(client, kept);
    const copies = await way.ready(seat, taken);
    lap("copied");
    const beside = (apart: NodeName | undefined, rather: NodeName | undefined, needs: OciPoint["needs"], size: number): Choose => (full) =>
      place(client, { needs, memory: size, apart: apart ? [apart] : [], rather, full });
    const gone = way.leave();
    gone.catch(() => undefined);
    const behind = async () => {
      const start = () => seat.start(copies, beside(on, machine.on, taken.needs, taken.shape.memory));
      await start().catch(async (error: unknown) => {
        if (!passes(error)) throw error;
        // There may be room for only one of the two.
        await gone;
        await start();
      });
      lap("started");
      // As long as the machine is there, a keeper that comes after this one may have it go on. So no copy has said a word by then.
      await way.still(seat, gone);
      await way.dress(seat, kept);
      lap("masked");
    };
    const before = async () => {
      await gone;
      lap("cleared");
      const gate = await Gate.again(client, next, (labels, create) => makeCopy(client, labels, beside(machine.on, on, next.needs, next.memory), create));
      await gate.meet(point, all);
      await gate.begin(options.mirror ? "none" : undefined);
      lap("gate");
      return gate;
    };
    const both = await Promise.allSettled([before(), behind()]);
    for (const one of both) if (one.status === "rejected") throw one.reason;
    const gate = (both[0] as PromiseFulfilledResult<Gate>).value;
    // It asks everybody now, and takes commands once it knows.
    await gate.up();
    lap("asked");
    // A gate without a mirror is never made again.
    if (!options.mirror) for (const seed of await client.point.list({ labels: { [SEED_FOR]: name } })) await client.point.remove(seed).catch(() => undefined);
    return { gate, kept, point, met: met.length, passing: passing.length, called, took, pause: Math.round(performance.now() - began) };
  } catch (error) {
    const why = reason(error);
    await way.back().catch(async (worse: unknown) => {
      const there = (await client.machine.list({ name })).some((m) => m.phase !== "stopped");
      const next = there ? `It runs, and lets its clients in again by itself within ${LEAVES_S / 60} minutes, or at once if you unkeep it` : "Its newest point has all of it: start over";
      throw new Error(`no gate could step in front of ${name}: ${why}. And what was done to it could not be taken back: ${reason(worse)}. ${next}`, { cause: error });
    });
    throw new Error(`no gate could step in front of ${name}, and it goes on as before: ${why}`, { cause: error });
  }
}

/**
 * A keeper may have died while its gate stepped in. Then its first point names the machine that it is of. If that one still
 * runs, it goes on as it is, and the point and all that was made from it go: it may have said more by now. If it had stopped
 * already, all that is left is to remove it. Says whether it runs.
 */
export async function setRight(client: Client, name: string): Promise<boolean> {
  const points = (await client.point.list({ labels: { [FOR]: name } })).filter((p) => p.labels?.[WAS]);
  if (points.length === 0) return false;
  const was = (await client.machine.list()).find((m): m is OciMachine => m.kind === "oci" && points.some((p) => p.labels![WAS] === m.id));
  if (!was) return false;
  const dead = (await client.node.list({ kind: "worker" })).some((w) => w.name === was.on && w.health === "dead");
  if (was.wanted === "stopped" || was.phase === "stopped" || dead) {
    await removeMachine(client, was.id);
    return false;
  }
  // Whoever is about to remove it looks for its point right before.
  for (const point of points) await client.point.remove(point);
  for (const copy of await client.machine.list({ labels: { [FOR]: name } })) if (copy.id !== was.id) await removeMachine(client, copy.id);
  await forgetGate(client, name);
  await inside(client, was, ["go-on"]);
  await sweepDisks(client, { [FOR]: name });
  await sweepDisks(client, { [SPARE_FOR]: name });
  return true;
}

/** Waits for this, but no longer than the machine may be halted that has been so since then. */
async function inTime<T>(since: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const late = AbortSignal.timeout(Math.max(1, Math.round(HALTED_MS - (performance.now() - since))));
  const over = new Promise<never>((_, reject) => late.addEventListener("abort", () => reject(new Error("it took too long to take a point of it"))));
  return Promise.race([work(late), over]);
}

/**
 * Halts a machine, and takes a point of it as it stands there, with all that it takes to make a copy. It stays halted then
 * until it is gone, or is told to go on.
 */
export async function takeHalted(client: Client, machine: OciMachine, seat: Seat, as: { readonly name: string; readonly labels: Record<string, string> }): Promise<{ readonly point: OciPoint; readonly copies: Copies }> {
  const began = performance.now();
  await inside(client, machine, ["halt", "--for", String(HALT_S)]);
  return inTime(began, async (signal) => {
    const point = await client.machine.capture(machine, as);
    await client.waitForReady(point, { signal });
    const [copies] = await Promise.all([seat.copies(point), inside(client, machine, ["halt", "--for", String(LEAVES_S)])]);
    return { point, copies };
  });
}

/** How far this has gone, and the way back from there. */
class Way {
  private began = 0;
  private halted = false;
  private taken: OciPoint | undefined;
  private left = false;

  constructor(
    private readonly client: Client,
    private readonly machine: OciMachine,
    private readonly was: Kept,
  ) {}

  /** From here on the machine hears nobody, and nobody hears it. */
  async halt(ports: readonly number[]): Promise<Halted> {
    // Whatever becomes of the answer.
    this.halted = true;
    this.began = performance.now();
    return JSON.parse(await this.run(this.machine, "halt", "--ports", ports.join(","), "--for", String(HALT_S))) as Halted;
  }

  /** Takes the point that the copy is made from. It has the list of its connections in it, and so has each point after it. */
  take(name: string, kept: Kept, met: readonly string[]): Promise<OciPoint> {
    return inTime(this.began, async (signal) => {
      await this.client.machine.fs.write(this.machine, MET, `${met.join("\n")}\n`, { user: "root" });
      const labels = { ...toLabels(kept), [FOR]: kept.name, [AT]: kept.ip, [BARE]: "yes", [WAS]: this.machine.id };
      this.taken = await this.client.machine.capture(this.machine, { name, labels });
      await this.client.waitForReady(this.taken, { signal });
      return this.taken;
    });
  }

  /** All that a copy takes. Nothing was said since the machine was halted, and now nothing will be until it is gone. */
  ready(seat: Seat, point: OciPoint): Promise<Copies> {
    return inTime(this.began, async () => (await Promise.all([seat.copies(point), this.run(this.machine, "halt", "--for", String(LEAVES_S))]))[0]);
  }

  /** Its place is for the others now. */
  async leave(): Promise<void> {
    // Another keeper that found the machine running has taken the point away, and the machine goes on.
    await this.client.point.get(this.taken!);
    this.left = true;
    await removeMachine(this.client, this.machine.id);
  }

  /** Waits until the machine is gone. The copy stays halted all the while. */
  async still(seat: Seat, gone: Promise<void>): Promise<void> {
    let longer: Promise<unknown> | undefined;
    const slow = setTimeout(() => {
      longer = seat.taken().then((copy) => copy && this.run(copy, "halt", "--for", String(LEAVES_S)));
      longer.catch(() => undefined);
    }, SLOW_MS);
    await gone.finally(() => clearTimeout(slow));
    await longer;
  }

  /** The copy goes on as the machine it was, and what it says to its clients goes to the gate. */
  async dress(seat: Seat, kept: Kept): Promise<void> {
    const copy = await seat.taken();
    if (!copy) throw new Error("the copy is gone");
    await mask(this.client, `${HOME}/gate`, copy, kept, true);
  }

  /** As it was before. */
  async back(): Promise<void> {
    const { client, was } = this;
    await forgetGate(client, was.name);
    if (this.left && this.taken) {
      // It may have stopped without being gone.
      await removeMachine(client, this.machine.id);
      // The kernel of this copy has all the connections, and they have this address in them.
      const seat = new Seat(client, was);
      await seat.clear();
      const copies = await seat.copies(this.taken);
      await seat.start(copies, (full) => place(client, { needs: this.taken!.needs, memory: this.taken!.shape.memory, rather: this.machine.on, full }));
      const machine = await seat.taken();
      if (!machine) throw new Error("the copy is gone");
      await this.run(machine, "go-on");
      await client.machine.update(machine, { labels: unkept(was) });
    } else if (this.halted) {
      for (const copy of await client.machine.list({ labels: { [FOR]: was.name } })) if (copy.id !== this.machine.id) await removeMachine(client, copy.id);
      await this.run(this.machine, "go-on");
    }
    // Also one that came too late.
    for (const point of await client.point.list({ labels: { [FOR]: was.name, [WAS]: this.machine.id } })) await client.point.remove(point).catch(() => undefined);
    await new Seat(client, was).sweep();
    await sweepDisks(client, { [SPARE_FOR]: was.name });
  }

  private run(machine: OciMachine, ...words: readonly string[]): Promise<string> {
    return inside(this.client, machine, words).catch((error: unknown) => {
      throw new Error(`the machine cannot ${words[0]}: ${reason(error).replace(/^twincut-gate: /, "")}`, { cause: error });
    });
  }
}

/** Its labels without the one that says that it is kept. */
export function unkept({ labels }: Pick<Kept, "labels">): Record<string, string> {
  const { [FOR]: _, ...rest } = labels;
  return rest;
}
