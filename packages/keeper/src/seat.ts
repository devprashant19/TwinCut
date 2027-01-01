import { failed, type Arrival, type BlockDevice, type Client, type DiskId, type NodeName, type OciMachine, type OciPoint, type OciResume } from "virtax";
import { FOR, onceFree, type Kept } from "./gate.js";

/** What a machine is made from: a copy of each disk of the point. */
export interface Copies {
  readonly image: OciResume;
  readonly blocks: readonly BlockDevice[];
}

const WAIT = { wait: true } as const;

/** The cluster gives up a machine of a worker that is gone only once it calls the worker dead, which takes 30 s unless it is told otherwise. */
const WORKER_GONE_MS = 180_000;

/** What a worker says of a copy of a machine that has seen a newer processor than its own. The cluster does not look at that when it places one. */
const UNFIT = "processor lacks features";

/** No worker that is there can run the machine. That says nothing against a point, and another worker may come. */
class NoneFits extends Error {}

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

  async taken(): Promise<OciMachine | undefined> {
    const [machine] = await this.client.machine.list({ labels: this.labels });
    return machine?.kind === "oci" ? machine : undefined;
  }

  /** Removes whatever is there, and says on which worker that was. Its disks stay. */
  async clear(): Promise<NodeName | undefined> {
    let was: NodeName | undefined;
    for (const machine of await this.client.machine.list({ labels: this.labels })) {
      was = machine.on;
      await removeMachine(this.client, machine.id);
    }
    return was;
  }

  async copies(point: OciPoint): Promise<Copies> {
    const copy = async (disk: DiskId) => this.client.disk.copy(disk, { name: this.kept.name, labels: this.labels }, WAIT);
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

  /** Starts a copy, on another worker if the one that `choose` names has no room after all. Says on which one. */
  async start({ image, blocks }: Copies, choose: (full: ReadonlySet<NodeName>) => Promise<NodeName | undefined>): Promise<NodeName | undefined> {
    const { name, labels, network, nic, ip, egress, names } = this.kept;
    const net = this.client.machine.device.net({ name: nic, network, ip, egress, names });
    const full = new Set(this.unfit);
    let on = await choose(full);
    for (;;) {
      if (!on && this.unfit.size > 0) throw new NoneFits(`${[...this.unfit].join(" and ")} cannot run it, since its processor lacks features that the machine has seen, and no other worker has room`);
      try {
        const where = on ? { on } : {};
        const made = await this.unlessUnfit((signal) => onceFree(() => this.client.machine.create({ name, labels, from: image, devices: [net, ...blocks], ...where }, { wait: true, signal })));
        if (!made) {
          await this.clear();
          for (const worker of this.unfit) full.add(worker);
          on = await choose(full);
          continue;
        }
        if (!("arrived" in made)) throw new Error("calledOff" in made ? `the copy did not start: ${made.why}` : "someone else changed the copy");
        return made.arrived.on;
      } catch (error) {
        if (!on || !failed(error) || error.failure.code !== "no-room") throw error;
        full.add(on);
        on = await choose(full);
      }
    }
  }

  /** Waits for the copy to run. Its worker would try again for minutes, so this stops when the worker says that it never can. */
  private async unlessUnfit(make: (signal: AbortSignal) => Promise<Arrival>): Promise<Arrival | undefined> {
    const never = new AbortController();
    const look = setInterval(() => {
      void this.taken().then((copy) => {
        if (!copy?.waiting?.includes(UNFIT)) return;
        this.unfit.add(copy.on);
        never.abort();
      }, () => undefined);
    }, 200);
    try {
      return await make(never.signal);
    } catch (error) {
      if (never.signal.aborted) return undefined;
      throw error;
    } finally {
      clearInterval(look);
    }
  }

  /**
   * Removes the disks of copies that are gone, once no point holds them any more. The disk the machine was first made
   * with is not one of them.
   */
  sweep(first?: () => Promise<void>): Promise<void> {
    return sweepDisks(this.client, this.labels, first);
  }
}

/** Removes the disks with these labels that no machine with them and no point holds. */
export async function sweepDisks(client: Client, labels: Record<string, string>, first: () => Promise<void> = async () => undefined): Promise<void> {
  const used = new Set<DiskId>();
  // The disks are listed first: one that is made after that is not looked at.
  const disks = await client.disk.list({ labels });
  for (const machine of await client.machine.list({ labels })) for (const d of machine.devices) if (d.kind === "block") used.add(d.disk);
  for (const point of await client.point.list()) for (const disk of Object.values(point.disks)) used.add(disk);
  for (const disk of disks) {
    if (used.has(disk.id)) continue;
    await first();
    await client.disk.remove(disk).catch(() => undefined);
  }
}

/** Whether a call failed for something that passes, such as a cluster without room. That says nothing against a point. */
export function passes(error: unknown): boolean {
  if (error instanceof NoneFits) return true;
  if (failed(error)) {
    const { class: kind, code } = error.failure;
    return (kind === "exhausted" || kind === "unavailable" || code === "address-taken") && code !== "closed" && code !== "cancelled";
  }
  // A gate that does not answer may be gone. But when the cluster does not answer either, nobody can tell.
  const cause = error instanceof Error ? error.cause : undefined;
  return failed(cause) && (cause.failure.code === "api-unreachable" || cause.failure.code === "no-leader");
}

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
      // One that could not be started yet is stopped, but not wanted so. And one is asked again every second, in case
      // it was just crashing and did not take notice.
      if (wanted !== "stopped" || (phase !== "stopped" && Date.now() - asked > 1000)) {
        asked = Date.now();
        await client.machine.stop(machine, { force: true });
      }
      await (disks ? client.machine.remove(machine, { disks }) : client.machine.remove(machine));
      return;
    } catch (error) {
      if (failed(error, "missing")) return;
      const running = failed(error) && error.failure.code === "wrong-phase";
      if (running ? Date.now() - began > WORKER_GONE_MS : ++tries > 50) throw error;
      await new Promise((r) => setTimeout(r, running ? 20 : 50));
    }
  }
}
