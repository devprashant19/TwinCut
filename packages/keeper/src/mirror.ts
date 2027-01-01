import type { Client, NodeName, OciMachine, OciPoint } from "virtax";
import { diskFor, FOR, Gate, GATE_FOR, hasEnded, HOME, IMAGE, KEY, netOf, reason, SEED_FOR, workerIsDead, type GateStatus } from "./gate.js";
import { place } from "./place.js";
import { makeCopy, NoneFits, removeMachine, sweepDisks, type Choose } from "./seat.js";

/**
 * On the machine that has the gate's log as well. The next gate is made from it. So the label goes before the gate is
 * told to go on without this one: what the gate says after that is not in this log.
 */
export const MIRROR_FOR = "twincut-mirror";

/** On one that no gate needs any more. */
const SPENT_FOR = "twincut-spent";

const PORT = 7000;
const MEMORY = 256 << 20;
const WAIT = { wait: true } as const;

/** How long the mirror may say nothing. Clients wait all the while. */
const SILENT_MS = 3_000;

/** How long the next gate may take to get the log. */
const READY_MS = 60_000;

/** How long to wait before a mirror is made again after that failed. */
const AGAIN_MS = 5_000;

export type MirrorEvent =
  | { readonly what: "mirrored"; readonly on: string }
  | { readonly what: "no-mirror"; readonly why: string };

/** The gate's machine is lost, and so is what it knew. */
export class LogLost extends Error {}

async function theMirror(client: Client, name: string): Promise<OciMachine | undefined> {
  const [machine] = await client.machine.list({ labels: { [MIRROR_FOR]: name } });
  return machine?.kind === "oci" ? machine : undefined;
}

const addressOf = (machine: OciMachine) => `${netOf(machine).ip}:${PORT}`;

/** The machine's worker. The loss of one should not take two of the three. */
async function runsOn(client: Client, name: string): Promise<NodeName[]> {
  return (await client.machine.list({ labels: { [FOR]: name } })).flatMap((m) => (m.kind === "oci" && m.on && !hasEnded(m) ? [m.on] : []));
}

/** Sees to it that the gate has a mirror on another worker, and goes on without one as long as there is none. */
export class Mirror {
  /** Since when it says nothing. */
  private silent = 0;
  /** When to try again, and what was in the way the last time. */
  private next = 0;
  private why = "";
  /** There may be machines that are not needed any more. */
  private left = true;

  constructor(
    private readonly client: Client,
    private readonly name: string,
    private readonly tell: (event: MirrorEvent) => void,
  ) {}

  /** Does what is due, as the gate's status says. The gate obeys only the keeper that is at work. */
  async tend(gate: Gate, { mirror }: GateStatus, keeper: string): Promise<void> {
    if (!mirror || !gate.mirrored) return;
    if (this.left) await this.sweep();
    if (mirror === "fenced" && (await this.hasAnother(gate))) {
      // That one has the log and goes on with it. The keeper finds it once this one is gone.
      await removeMachine(this.client, gate.machine.id, "all");
      return;
    }
    const machine = await theMirror(this.client, this.name);
    if (mirror === "alone") {
      // It may have joined since the gate said so.
      if (machine && (await gate.status()).mirror === "alone") await this.spend(machine);
      else if (!machine && Date.now() >= this.next) {
        await this.add(gate, keeper).catch((error: unknown) => this.complain(reason(error)));
      }
      return;
    }
    const why = await this.trouble(gate, mirror, machine);
    if (why === undefined) return;
    if (machine) await this.spend(machine);
    await gate.command("mirror", "none", "by", keeper);
    this.silent = 0;
    this.complain(why);
  }

  /** Whether there is a machine for another gate than this one. */
  private async hasAnother(gate: Gate): Promise<boolean> {
    for (const machine of await this.client.machine.list({ labels: { [GATE_FOR]: this.name } })) {
      if (machine.kind === "oci" && machine.id !== gate.machine.id && !(await Gate.of(this.client, machine).gone())) return true;
    }
    return false;
  }

  complain(why: string): void {
    if (why !== this.why) this.tell({ what: "no-mirror", why });
    this.why = why;
  }

  /** Says why the gate has to go on without this one, if it has to. */
  private async trouble(gate: Gate, mirror: string, machine: OciMachine | undefined): Promise<string | undefined> {
    // Somebody who has the key took the log, and the mirror takes no more from this gate. But clients speak to the gate's
    // address, which one machine has at a time, and a gate is made only under its label. This one has the address, and
    // there is no other with the label. So nobody was told anything that is not in this gate's own log, and it can go on.
    // The mirror goes first, as always: what it has is of no use any more.
    if (mirror === "fenced") return "another gate took the log from the mirror and is not there any more";
    if (!machine) return "the mirror's machine was removed";
    if (hasEnded(machine)) return "the mirror's machine stopped";
    if (await workerIsDead(this.client, machine)) return "the mirror's worker is gone";
    if (mirror === "away") {
      this.silent ||= Date.now();
      return Date.now() - this.silent > SILENT_MS ? "the mirror says nothing" : undefined;
    }
    this.silent = 0;
    if (machine.on === gate.machine.on && (await this.elsewhere(gate))) return "the mirror is on the gate's worker, and there is another one now";
    return undefined;
  }

  /** A worker that is not lost together with the gate's. */
  private async elsewhere(gate: Gate): Promise<NodeName | undefined> {
    const on = await place(this.client, { needs: gate.machine.needs, memory: MEMORY, apart: [gate.machine.on, ...(await runsOn(this.client, this.name))] });
    return on === gate.machine.on ? undefined : on;
  }

  private async spend(machine: OciMachine): Promise<void> {
    this.left = true;
    await this.client.machine.update(machine, { labels: { [SPENT_FOR]: this.name } });
  }

  private async add(gate: Gate, keeper: string): Promise<void> {
    const { client, name } = this;
    this.next = Date.now() + AGAIN_MS;
    const on = await this.elsewhere(gate);
    if (!on) return this.complain("there is no other worker with room for the mirror");
    const { fs } = client.machine;
    const key = await fs.read(gate.machine, KEY).catch((error: unknown) => String(error));
    // A gate from before there were keys has none, and needs to be made anew.
    if (typeof key === "string") return this.complain(`the key for the mirror is not on the gate's machine: ${key}`);
    const labels = { [MIRROR_FOR]: name };
    this.left = true;
    const from = await diskFor(client, name, IMAGE, { name: `${name}-mirror`, labels });
    const made = await client.machine.create(
      {
        name: `${name}-mirror`,
        labels,
        on,
        from,
        cpus: 1,
        memory: MEMORY,
        command: ["sh", "-c"],
        args: [`while :; do [ -e ${HOME}/gate ] && ${HOME}/gate mirror --listen 0.0.0.0:${PORT} --log ${HOME}/log --key ${KEY} >>${HOME}/out 2>&1; sleep 0.1; done`],
        devices: [client.machine.device.net({ name: "eth0", network: netOf(gate.machine).network })],
      },
      WAIT,
    );
    if (!("arrived" in made) || made.arrived.kind !== "oci") throw new Error("the mirror's machine did not start");
    const machine = made.arrived;
    await fs.mkdir(machine, HOME);
    await fs.write(machine, KEY, key, { mode: 0o600 });
    await fs.write(machine, `${HOME}/gate.new`, await fs.read(gate.machine, `${HOME}/gate`), { mode: 0o755 });
    await fs.rename(machine, `${HOME}/gate.new`, `${HOME}/gate`);
    // From the next command on, clients wait for it.
    const { code } = await client.machine.exec(machine, ["sh", "-c", `until nc -z 127.0.0.1 ${PORT}; do sleep 0.05; done`], { timeout: 10 });
    if (code !== 0) throw new Error("the mirror did not start");
    await gate.command("mirror", addressOf(machine), "by", keeper);
    [this.next, this.why] = [0, ""];
    this.tell({ what: "mirrored", on });
  }

  /** Removes what is not needed any more. A machine on a worker that is gone goes once the cluster gives that up. */
  private async sweep(): Promise<void> {
    const spent = await this.client.machine.list({ labels: { [SPENT_FOR]: this.name } });
    for (const { id, wanted } of spent) {
      if (wanted !== "stopped") await this.client.machine.stop(id, { force: true });
      await this.client.machine.remove(id, { disks: "all" }).catch(() => undefined);
    }
    if (spent.length > 0) return;
    await sweepDisks(this.client, { [MIRROR_FOR]: this.name });
    this.left = false;
  }
}

/** Whether there is anything that the next gate of this machine can be made from. */
export async function canGoOn(client: Client, name: string): Promise<boolean> {
  return (await theMirror(client, name)) !== undefined;
}

/**
 * The gate that takes the place of one whose machine is lost. Any number of keepers may ask for it: the address is there
 * once, so one of them makes that gate, and the others find it.
 */
export async function nextGate(client: Client, name: string): Promise<Gate> {
  try {
    return await findNext(client, name);
  } catch (error) {
    // Nothing of what is left is of any use then.
    if (error instanceof LogLost) await forgetGate(client, name);
    throw error;
  }
}

async function findNext(client: Client, name: string): Promise<Gate> {
  let gate: Gate | undefined;
  for (const machine of await client.machine.list({ labels: { [GATE_FOR]: name } })) {
    if (machine.kind !== "oci") continue;
    const one = Gate.of(client, machine);
    // It goes before the mirror is chosen. So no keeper can still tell it to go on without that one.
    if (await one.gone()) await removeMachine(client, machine.id, "all");
    else gate = one;
  }
  const mirror = await theMirror(client, name);
  if (!gate) {
    const [seed] = (await client.point.list({ labels: { [SEED_FOR]: name } })).sort((a, b) => Number(b.ready) - Number(a.ready) || b.made.getTime() - a.made.getTime());
    if (!mirror || seed?.kind !== "oci") throw new LogLost("the gate's machine is lost, and nobody else has its log");
    gate = await make(client, name, seed, mirror);
  }
  if (!(await gate.complete())) {
    if (!mirror) throw new LogLost("the gate's machine is lost, and nobody else has its log");
    const begun = gate;
    // Another keeper may have done the same at the same time.
    await begun.begin(addressOf(mirror)).catch(async (error: unknown) => {
      if (!(await begun.complete())) throw error;
    });
  }
  return ready(gate);
}

async function make(client: Client, name: string, seed: OciPoint, mirror: OciMachine, again = false): Promise<Gate> {
  const choose: Choose = async (full) => place(client, { needs: seed.needs, memory: seed.shape.memory, apart: [mirror.on, ...(await runsOn(client, name))], full });
  let other: Gate | undefined;
  const enough = async () => (other = await Gate.find(client, name)) !== undefined;
  try {
    return await Gate.again(client, await Gate.next(client, seed), (labels, create) => makeCopy(client, labels, choose, create), enough);
  } catch (error) {
    await sweepDisks(client, { [GATE_FOR]: name }).catch(() => undefined);
    if (other) return other;
    const on = error instanceof NoneFits && !again ? await choose(new Set()) : undefined;
    if (!on) throw error;
    return await make(client, name, await refit(client, name, seed, on), mirror, true);
  }
}

/** The machine that it takes is gone again in any case. */
async function refit(client: Client, name: string, seed: OciPoint, on: NodeName): Promise<OciPoint> {
  try {
    return await Gate.refit(client, seed, on);
  } finally {
    await sweepSeeds(client, name).catch(() => undefined);
  }
}

async function sweepSeeds(client: Client, name: string): Promise<void> {
  const labels = { [SEED_FOR]: name };
  for (const machine of await client.machine.list({ labels })) await removeMachine(client, machine.id, "all");
  await sweepDisks(client, labels);
}

/** Waits until it has the log, unless there is none. */
async function ready(gate: Gate): Promise<Gate> {
  for (const end = Date.now() + READY_MS; ; ) {
    try {
      await gate.up(1_000);
      return gate;
    } catch (error) {
      if (await gate.hasNoLog()) throw new LogLost("the gate's machine is lost, and the mirror did not have all of its log yet");
      if (Date.now() > end) throw error;
    }
  }
}

/** Removes the gate, and all that another one could be made from. */
export async function forgetGate(client: Client, name: string): Promise<void> {
  // The gate goes last. Without it, another keeper would take what is left here for what it has to go on with.
  for (const label of [MIRROR_FOR, SPENT_FOR, GATE_FOR]) {
    for (const machine of await client.machine.list({ labels: { [label]: name } })) await removeMachine(client, machine.id, "all");
  }
  for (const point of await client.point.list({ labels: { [SEED_FOR]: name } })) await client.point.remove(point);
  await sweepSeeds(client, name);
  for (const label of [MIRROR_FOR, GATE_FOR]) await sweepDisks(client, { [label]: name });
}
