import { failed, type Arrival, type BlockDevice, type Client, type DiskId, type Machine, type NodeName, type OciMachine, type OciPoint, type OciResume } from "virtax";
import { FACE, FOR, GateStuck, isMasked, netOf, NoAnswer, onceFree, SECOND_FOR, type Create, type Kept } from "./gate.js";

/** What a machine is made from: a copy of each disk of the point. */
export interface Copies {
  readonly image: OciResume;
  readonly blocks: readonly BlockDevice[];
}

const WAIT = { wait: true } as const;

/** Names a worker, but none of those that are full. */
export type Choose = (full: ReadonlySet<NodeName>) => Promise<NodeName | undefined>;

interface Described {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
}

/** The cluster gives up a machine of a worker that is gone only once it calls the worker dead, which takes 30 s unless it is told otherwise. */
export const WORKER_GONE_MS = 180_000;

/** How soon a machine is told again to stop that has not done so. */
const ASK_AGAIN_MS = 150;

/** What a worker says of a copy of a machine that has seen a newer processor than its own. The cluster does not look at that when it places one. */
const UNFIT = "processor lacks features";

/** No worker that is there can run the machine. That says nothing against a point, and another worker may come. */
export class NoneFits extends Error {}

/** The place of the machine that is kept: its name, its address and its labels, whichever machine is there now. */
export class Seat {
  /** Workers that lack something that the machine has seen. It is shown the same processor for life, so they will never do. */
  private readonly unfit = new Set<NodeName>();

  constructor(
    private readonly client: Client,
    readonly kept: Kept,
  ) {}

  private get labels() {
    return { [FOR]: this.kept.name };
  }

  private get secondLabels() {
    return { [SECOND_FOR]: this.kept.name };
  }

  async taken(): Promise<OciMachine | undefined> {
    const machines = await this.client.machine.list({ labels: this.labels });
    // One whose place a second machine took may still be there for a while.
    return machines.find((m): m is OciMachine => m.kind === "oci" && netOf(m).ip === this.kept.ip);
  }

  /** Removes whatever is there, and says on which worker that was. Its disks stay. */
  async clear(): Promise<NodeName | undefined> {
    let was: NodeName | undefined;
    for (const machine of await this.client.machine.list({ labels: this.labels })) {
      was = machine.on;
      await removeMachine(this.client, machine.id);
    }
    await this.clearSecond();
    return was;
  }

  /**
   * Begins to remove whatever is there now, and says on which worker the machine was. `free` is over once nothing has
   * this address any more. That may take long: a worker that is gone lets go of nothing before the cluster calls it dead.
   */
  async vacate(address: string, leaving: Map<string, Promise<void>>): Promise<{ was: NodeName | undefined; free: Promise<void> }> {
    const [ours, seconds] = await Promise.all([this.labels, this.secondLabels].map((labels) => this.client.machine.list({ labels })));
    const there = [...ours!, ...seconds!].filter((m): m is OciMachine => m.kind === "oci");
    for (const { id } of there) {
      if (leaving.has(id)) continue;
      const gone = removeMachine(this.client, id).finally(() => leaving.delete(id));
      gone.catch(() => undefined);
      leaving.set(id, gone);
    }
    const free = Promise.all(there.filter((m) => netOf(m).ip === address).map((m) => leaving.get(m.id))).then(() => undefined);
    free.catch(() => undefined);
    return { was: ours!.at(-1)?.on, free };
  }

  async clearSecond(): Promise<void> {
    for (const machine of await this.client.machine.list({ labels: this.secondLabels })) await removeMachine(this.client, machine.id);
  }

  /** Removes those that are not at the machine's address: a second one took their place. */
  async clearOthers(): Promise<void> {
    for (const m of await this.client.machine.list({ labels: this.labels })) {
      if (m.kind === "oci" && netOf(m).ip !== this.kept.ip) await removeMachine(this.client, m.id);
    }
  }

  /** The second machine at this address is the machine now, and says so. */
  async take(ip: string): Promise<OciMachine | undefined> {
    const [seconds, ours] = await Promise.all([this.secondLabels, this.labels].map((labels) => this.client.machine.list({ labels })));
    const machine = [...seconds!, ...ours!].find((m): m is OciMachine => m.kind === "oci" && netOf(m).ip === ip);
    if (!machine) return undefined;
    const { name, nic, names } = this.kept;
    await this.client.machine.update(machine, { name, labels: allLabels(this.kept) });
    if (names.length > 0) await this.client.machine.setNames(machine, nic, names);
    return machine;
  }

  async copies(point: OciPoint, labels: Readonly<Record<string, string>> = this.labels): Promise<Copies> {
    const copy = async (disk: DiskId) => this.client.disk.copy(disk, { name: this.kept.name, labels }, WAIT);
    const { boot, ...others } = point.disks;
    if (!boot) throw new Error(`${point.name ?? point.id} has no boot disk`);
    const [image, ...blocks] = await Promise.all([
      copy(boot).then((disk) => this.client.image.point(point, { disk })),
      ...Object.entries(others).map(async ([name, disk]) => {
        const mountAt = this.kept.mounts[name];
        return this.client.machine.device.block({ name, disk: await copy(disk), ...(mountAt ? { mountAt } : {}) });
      }),
    ]);
    return { image, blocks };
  }

  /** Starts a copy in the machine's place, and says on which worker. */
  async start(copies: Copies, choose: Choose): Promise<NodeName | undefined> {
    const { name, ip, names } = this.kept;
    return (await this.make(copies, choose, { name, labels: allLabels(this.kept) }, { ip, names })).on;
  }

  /** Starts a copy beside the machine. It has whatever address is free. */
  startSecond(copies: Copies, choose: Choose): Promise<OciMachine> {
    return this.make(copies, choose, { name: `${this.kept.name}-second`, labels: this.secondLabels }, {});
  }

  /** Starts a copy that takes no part in anything. */
  startScene(copies: Copies, choose: Choose, as: Described): Promise<OciMachine> {
    return this.make(copies, choose, as, {});
  }

  private async make({ image, blocks }: Copies, choose: Choose, as: Described, net: { ip?: string; names?: readonly string[] }): Promise<OciMachine> {
    const { network, nic, egress } = this.kept;
    const device = this.client.machine.device.net({ name: nic, network, egress, ...net });
    return makeCopy(this.client, as.labels, choose, (where, signal) => onceFree(() => this.client.machine.create({ ...as, from: image, devices: [device, ...blocks], ...where }, { wait: true, signal })), this.unfit);
  }

  /**
   * Removes the disks of copies that are gone, once no point holds them any more. The disk the machine was first made
   * with is not one of them.
   */
  sweep(first?: () => Promise<void>): Promise<void> {
    return sweepDisks(this.client, this.labels, first);
  }
}

/**
 * Makes a machine from a point, on another worker if the one that `choose` names has no room after all, is lost meanwhile, or
 * has a processor that lacks something. Those last ones go into `unfit`.
 */
export async function makeCopy(client: Client, labels: Readonly<Record<string, string>>, choose: Choose, create: Create, unfit = new Set<NodeName>()): Promise<OciMachine> {
  const full = new Set(unfit);
  for (;;) {
    const on = await choose(full);
    if (!on && unfit.size > 0) throw new NoneFits(`${[...unfit].join(" and ")} cannot run it, since its processor lacks features that the machine has seen, and no other worker has room`);
    try {
      const made = await unlessNever(client, labels, { unfit, full }, (signal) => create(on ? { on } : {}, signal));
      if (made && !("arrived" in made)) throw new Error("calledOff" in made ? `the copy did not start: ${made.why}` : "someone else changed the copy");
      if (made) return made.arrived as OciMachine;
      for (const worker of unfit) full.add(worker);
    } catch (error) {
      if (!on || !failed(error) || error.failure.code !== "no-room") throw error;
      full.add(on);
    }
  }
}

/**
 * Waits for the copy to run. Its worker would try again for minutes, so this takes it away when the worker says that it never
 * can. And on a worker that the cluster has called dead it would wait for ever.
 */
async function unlessNever(client: Client, labels: Readonly<Record<string, string>>, { unfit, full }: Record<"unfit" | "full", Set<NodeName>>, make: (signal: AbortSignal) => Promise<Arrival>): Promise<Arrival | undefined> {
  const never = new AbortController();
  // Another machine with these labels may still be on a worker that was lost earlier.
  const before = new Set((await client.machine.list({ labels })).map((m) => m.id));
  let copy: Machine | undefined;
  let lost = false;
  const find = async () => {
    const machines = (await client.machine.list({ labels })).filter((m) => !before.has(m.id));
    copy ??= machines.find((m) => m.waiting?.includes(UNFIT));
    if (!copy && machines.length > 0) {
      const dead = new Set((await client.node.list({ kind: "worker" })).filter((w) => w.health === "dead").map((w) => w.name));
      copy ??= machines.find((m) => dead.has(m.on));
      lost = copy !== undefined;
    }
    if (copy) never.abort();
  };
  const look = setInterval(() => void find().catch(() => undefined), 200);
  try {
    return await make(never.signal);
  } catch (error) {
    if (!copy) throw error;
    (lost ? full : unfit).add(copy.on);
    await removeMachine(client, copy.id);
    return undefined;
  } finally {
    clearInterval(look);
  }
}

function allLabels(kept: Kept): Readonly<Record<string, string>> {
  return isMasked(kept) ? { ...kept.labels, [FACE]: kept.face! } : kept.labels;
}

/** Removes the disks with these labels that no machine and no point holds. */
export async function sweepDisks(client: Client, labels: Record<string, string>, first: () => Promise<void> = async () => undefined): Promise<void> {
  const used = new Set<DiskId>();
  // The disks are listed first: one that is made after that is not looked at.
  const disks = await client.disk.list({ labels });
  for (const machine of await client.machine.list()) for (const d of machine.devices) if (d.kind === "block") used.add(d.disk);
  for (const point of await client.point.list()) for (const disk of Object.values(point.disks)) used.add(disk);
  for (const disk of disks) {
    if (used.has(disk.id)) continue;
    await first();
    await client.disk.remove(disk).catch(() => undefined);
  }
}

/** Whether a call failed for something that passes, such as a cluster without room. That says nothing against a point. */
export function passes(error: unknown): boolean {
  if (error instanceof NoneFits || error instanceof GateStuck || error instanceof StillThere || isUnknown(error)) return true;
  if (!failed(error)) return false;
  const { class: kind, code } = error.failure;
  return (kind === "exhausted" || kind === "unavailable" || code === "address-taken") && code !== "closed" && code !== "cancelled";
}

/** Whether the cluster's API itself does not answer. */
export function isAway(error: unknown): boolean {
  if (failed(error)) return error.failure.code === "api-unreachable" || error.failure.code === "no-leader" || error.failure.code === "connection-lost";
  return error instanceof Error && isAway(error.cause);
}

/** Whether nobody knows if what was asked for was done. It may be asked for again only if it does no harm twice. */
export function isUnknown(error: unknown): boolean {
  if (error instanceof NoAnswer) return !failed(error.cause) || passes(error.cause) || error.cause.failure.class === "conflict";
  return isAway(error);
}

/** Its worker may take a moment to let go of it after the machine is gone. One that is dead does not, and then the disk stays. */
async function removeDisk(client: Client, disk: DiskId): Promise<void> {
  for (let tries = 0; tries < 50; tries++) {
    const error: unknown = await client.disk.remove(disk).then(() => undefined, (error: unknown) => error);
    if (!failed(error) || error.failure.code !== "disk-not-let-go" || !("worker" in error.failure)) return;
    const { worker } = error.failure;
    if ((await client.node.list({ kind: "worker" })).some((w) => w.name === worker && w.health === "dead")) return;
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** A machine does not stop, for instance since the cluster does not call its worker dead yet. */
class StillThere extends Error {}

/**
 * Stops the machine and removes it. A worker that is gone never says that the machine stopped, so nothing here
 * waits to hear that: the cluster lets the machine be removed once it calls the worker dead.
 */
export async function removeMachine(client: Client, machine: OciMachine["id"], disks?: "all"): Promise<void> {
  const began = Date.now();
  let asked = 0;
  for (let tries = 0; ; ) {
    try {
      const { phase, wanted } = await client.machine.get(machine);
      // One that could not be started yet is stopped, but not wanted so. And one is asked again and again, in case it was
      // just crashing and did not take notice.
      if (wanted !== "stopped" || (phase !== "stopped" && Date.now() - asked > ASK_AGAIN_MS)) {
        asked = Date.now();
        await client.machine.stop(machine, { force: true });
      }
      const { left } = await client.machine.remove(machine);
      if (disks) for (const disk of left) await removeDisk(client, disk);
      return;
    } catch (error) {
      if (failed(error, "missing")) return;
      const running = failed(error) && error.failure.code === "wrong-phase";
      if (running && Date.now() - began > WORKER_GONE_MS) throw new StillThere(`${machine} does not stop`, { cause: error });
      if (!running && ++tries > 50) throw error;
      await new Promise((r) => setTimeout(r, running ? 20 : 50));
    }
  }
}
