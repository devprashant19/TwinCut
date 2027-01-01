import type { Client, NodeName, OciMachine, OciPoint } from "virtax";
import { AT, BARE, FOR, Gate, HOME, isMasked, MET, pointName, reason, SEED_FOR, SPARE_FOR, toLabels, type GateOptions, type Kept } from "./gate.js";
import { forgetGate } from "./mirror.js";
import { place } from "./place.js";
import { makeCopy, passes, removeMachine, Seat, sweepDisks, type Choose } from "./seat.js";
import { mask } from "./second.js";

/** The machine goes on by itself after this long, in seconds, if nobody is there any more who would take its place. */
const HALT_S = 60;

/** After this long it is too late to remove it: it might have gone on before it is gone, and said what no copy knows. */
const HALTED_MS = (HALT_S * 1000) / 2;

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
    const copies = await seat.copies(taken);
    lap("copied");
    way.sure(began);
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
    await way.back().catch((worse: unknown) => {
      throw new Error(`no gate could step in front of ${name}: ${why}. And it could not get its address back: ${reason(worse)}. Its newest point has all of it: start over`, { cause: error });
    });
    throw new Error(`no gate could step in front of ${name}, and it goes on as before: ${why}`, { cause: error });
  }
}

/** How far this has gone, and the way back from there. */
class Way {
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
    return JSON.parse(await this.run(this.machine, "halt", "--ports", ports.join(","), "--for", String(HALT_S))) as Halted;
  }

  /** Takes the point that the copy is made from. It has the list of its connections in it, and so has each point after it. */
  async take(name: string, kept: Kept, met: readonly string[]): Promise<OciPoint> {
    await this.client.machine.fs.write(this.machine, MET, `${met.join("\n")}\n`, { user: "root" });
    this.taken = await this.client.machine.capture(this.machine, { name, labels: { ...toLabels(kept), [FOR]: kept.name, [AT]: kept.ip, [BARE]: "yes" } });
    await this.client.waitForReady(this.taken);
    return this.taken;
  }

  /** Nothing was said since it was halted, and nothing will be. */
  sure(since: number): void {
    if (performance.now() - since > HALTED_MS) throw new Error("it took too long to take a point of it");
  }

  /** Its place is for the others now. */
  async leave(): Promise<void> {
    this.left = true;
    await removeMachine(this.client, this.machine.id);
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
    } else if (this.halted) await this.run(this.machine, "go-on");
    if (this.taken) await client.point.remove(this.taken).catch(() => undefined);
    await new Seat(client, was).sweep();
    await sweepDisks(client, { [SPARE_FOR]: was.name });
  }

  private async run(machine: OciMachine, ...words: readonly string[]): Promise<string> {
    const { code, output, errors } = await this.client.machine.exec(machine, [`${HOME}/gate`, ...words], { user: "root", timeout: 10 });
    if (code !== 0) throw new Error(`the machine cannot ${words[0]}: ${Buffer.from(errors).toString().trim()}`);
    return Buffer.from(output).toString();
  }
}

/** Its labels without the one that says that it is kept. */
export function unkept({ labels }: Pick<Kept, "labels">): Record<string, string> {
  const { [FOR]: _, ...rest } = labels;
  return rest;
}
