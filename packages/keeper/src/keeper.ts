import { randomUUID } from "node:crypto";
import { failed, type BlockDevice, type Client, type DiskId, type NodeName, type OciMachine, type OciPoint, type OciResume } from "virtax";
import { FOR, Gate, GATE_FOR, netOf, type GateOptions, type GateStatus, type Kept } from "./gate.js";
import { place } from "./place.js";

export interface KeeperOptions {
  /** Milliseconds between two points. */
  readonly every?: number;
  /** How many points are kept. An older one is only needed when a newer one cannot be used. */
  readonly keep?: number;
  readonly tell?: (event: KeeperEvent) => void;
}

export interface Recovery {
  readonly why: string;
  readonly point: string;
  readonly paced: boolean;
  /** The worker that the machine was on, if it was still there to be asked, and the one it is on now. */
  readonly from?: NodeName;
  readonly to?: NodeName;
  /** How old the point was when the machine was lost, in milliseconds. */
  readonly age: number;
  /** Milliseconds for each step, as the keeper saw them. */
  readonly took: Readonly<Record<string, number>>;
  readonly gate: GateStatus["recovery"];
}

export type KeeperEvent = { readonly at: number } & (
  | { readonly what: "protected"; readonly address: string; readonly machine: string }
  | { readonly what: "point"; readonly point: string; readonly answered: number; readonly ready: number }
  | { readonly what: "no-point"; readonly why: string }
  | { readonly what: "lost"; readonly why: string }
  | { readonly what: "cut"; readonly why: string }
  | { readonly what: "refused"; readonly point: string; readonly paced: boolean; readonly why: string }
  | { readonly what: "recovered"; readonly recovery: Recovery }
  | { readonly what: "given-up"; readonly why: string }
);

type Said<E> = E extends unknown ? Omit<E, "at"> : never;

/** What a machine is made from: a copy of each disk of the point. */
interface Copies {
  readonly image: OciResume;
  readonly blocks: readonly BlockDevice[];
}

const WAIT = { wait: true } as const;

/** The cluster gives up a machine of a worker that is gone only once it calls the worker dead, which takes 30 s unless it is told otherwise. */
const WORKER_GONE_MS = 180_000;

/** A machine that lived this long after it came back is not dying of what it was fed. */
const PROVEN_MS = 30_000;

/** Keeps one machine: takes points of it, sees when it is lost, and brings it back behind its connections. */
export class Keeper {
  private readonly every: number;
  private readonly keep: number;
  private readonly stopping = new AbortController();
  /** Why a look at the machine is due before the next timer. */
  private alarm: (() => void) | undefined;
  private alarmed = false;
  private nextPoint = 0;
  private lastPoint = 0;
  private taken = 0;
  /** The point that the machine last came back from, and until when it is kept beside the newest ones. */
  private proven = { point: "", until: 0 };
  private readonly id = randomUUID().slice(0, 8);
  private running = false;
  /** Whoever asks for the machine to be brought back while that is under way waits for the same thing. */
  private recovering: Promise<boolean> | undefined;

  private constructor(
    private readonly client: Client,
    readonly gate: Gate,
    private readonly kept: Kept,
    private readonly options: KeeperOptions,
  ) {
    this.every = options.every ?? 30_000;
    this.keep = Math.max(1, options.keep ?? 3);
  }

  /** Puts a gate in front of a running machine, or finds the one that is there, and takes a first point. */
  static async protect(client: Client, name: string, gate: GateOptions, options: KeeperOptions = {}): Promise<Keeper> {
    const known = await Gate.find(client, name);
    if (await known?.complete()) return Keeper.resume(client, name, options);
    if (known) await removeMachine(client, known.machine.id, "all");
    const machine = await theOne(client, { name }, `no machine is called ${name}`);
    if (machine.phase !== "running") throw new Error(`${name} is ${machine.phase}`);
    const net = netOf(machine);
    const mounts = machine.devices.flatMap((d) => (d.kind === "block" && !d.boot && d.mountAt ? [[d.name, d.mountAt] as const] : []));
    const kept: Kept = {
      name,
      labels: { ...machine.labels, [FOR]: name },
      network: net.network,
      nic: net.name,
      ip: net.ip,
      egress: net.egress,
      names: net.names,
      mounts: Object.fromEntries(mounts),
    };
    await client.machine.update(machine, { labels: kept.labels });
    const made = await Gate.create(client, kept, gate, await place(client, machine.needs, machine.on));
    const keeper = new Keeper(client, made, kept, options);
    keeper.tell({ what: "protected", address: made.address, machine: machine.id });
    await keeper.takePoint();
    return keeper;
  }

  /** Goes on where another keeper stopped. All it has to know is in the cluster and in the gate. */
  static async resume(client: Client, name: string, options: KeeperOptions = {}): Promise<Keeper> {
    const gate = await Gate.find(client, name);
    if (!gate) throw new Error(`${name} has no gate`);
    await gate.up();
    return new Keeper(client, gate, await gate.kept(), options);
  }

  stop(): void {
    this.stopping.abort();
    this.raise();
  }

  /**
   * Keeps the machine until it is told to stop, or until no point brings the machine back. Any number of
   * keepers may run for one machine: one is at work, and another takes over seconds after that one is gone.
   */
  async run(): Promise<"stopped" | "given-up"> {
    void this.listen();
    void this.follow();
    this.running = true;
    try {
      while (!this.stopping.signal.aborted) {
        this.alarmed = false;
        const status = await this.hold();
        if (status.keeper !== this.id) {
          await this.pause(500);
          continue;
        }
        const why = await this.trouble(status);
        if (why !== undefined) {
          try {
            if (!(await this.recover(why))) return "given-up";
          } catch (error) {
            // One that was held up for long enough finds another at work, and leaves it to that one.
            if ((await this.hold()).keeper === this.id) throw error;
          }
        } else if (Date.now() >= this.due(status)) {
          await this.takePoint();
        } else if (!this.alarmed) {
          await this.quiet(Math.min(1000, this.nextPoint - Date.now()));
        }
      }
      return "stopped";
    } finally {
      this.running = false;
      await this.release();
    }
  }

  /** Says that this keeper is at work, unless another one is. The answer tells which one it is. */
  private async hold(): Promise<GateStatus> {
    await this.gate.up();
    return this.gate.command("hold", this.id);
  }

  private async release(): Promise<void> {
    await this.gate.command("release", this.id).catch(() => undefined);
  }

  /** When the next point is due: sooner when the log fills up, as the gate gives points up once it is full. */
  private due({ log, points }: GateStatus): number {
    const soon = !points.some((p) => p.ready) || log.bytes > log.limit / 2;
    return soon ? Math.min(this.nextPoint, this.lastPoint + 1000) : this.nextPoint;
  }

  // --- Noticing ---

  private raise(): void {
    this.alarmed = true;
    this.alarm?.();
  }

  private quiet(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, ms);
      this.alarm = () => {
        clearTimeout(timer);
        resolve();
      };
    });
  }

  /** The gate notices first: it sees the machine's kernel ten times a second. */
  private async listen(): Promise<void> {
    while (!this.stopping.signal.aborted) {
      try {
        for await (const status of this.gate.changes(this.stopping.signal)) {
          if (status.state !== "live") this.raise();
        }
      } catch {
        // The gate or the way to it is gone for now. The loop below looks once a second by itself.
      }
      await this.pause(200);
    }
  }

  private async follow(): Promise<void> {
    while (!this.stopping.signal.aborted) {
      try {
        for await (const event of this.client.events.watch({ signal: this.stopping.signal })) {
          if (event.what === "machine-phase" || event.what === "machine-removed" || event.what === "node-health") this.raise();
        }
      } catch {
        // As above.
      }
      await this.pause(200);
    }
  }

  private pause(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms).unref());
  }

  /** Says why the machine has to be brought back, if it has to. */
  private async trouble(status: GateStatus): Promise<string | undefined> {
    const machine = await this.current();
    if (machine?.phase === "paused" || machine?.phase === "hibernated") return undefined;
    switch (status.state) {
      case "live":
        if (!machine) return "the machine was removed";
        return machine.phase === "stopped" ? "the machine stopped" : undefined;
      case "suspect":
        return status.why ?? "the machine is not itself";
      case "lost":
        return status.why ?? "it was lost before this keeper looked";
      case "refused":
        return status.why ?? "the last copy was refused";
      default:
        return "a recovery was cut short";
    }
  }

  private async current(): Promise<OciMachine | undefined> {
    const [machine] = await this.client.machine.list({ labels: { [FOR]: this.kept.name } });
    return machine?.kind === "oci" ? machine : undefined;
  }

  /**
   * Goes back to right before the last request that holds `text`, as if nothing had happened since. All
   * connections break. What services were asked since stays done. The keeper that is at work, here or
   * elsewhere, brings the machine back. If none is, this one does.
   */
  async rewind(text: string): Promise<boolean> {
    await this.gate.command("rewind", Buffer.from(text).toString("hex"));
    this.raise();
    for (const end = Date.now() + 60_000; Date.now() < end; await this.pause(50)) {
      const { state, keeper } = await (this.running ? this.gate.status() : this.hold());
      if (state === "live") return true;
      if (this.running && keeper === this.id && this.recovering) return this.recovering;
      if (this.running || keeper !== this.id) continue;
      return this.recover(`it goes back to before "${text}"`).finally(() => this.release());
    }
    return false;
  }

  // --- Points ---

  private points(): Promise<OciPoint[]> {
    return this.client.point.list({ labels: { [FOR]: this.kept.name } }) as Promise<OciPoint[]>;
  }

  async takePoint(): Promise<string | undefined> {
    const name = await (this.running ? this.atWork(() => this.capture()) : this.capture());
    // What is left over now goes the next time. The new point is good either way.
    if (name) await this.prune().catch(() => undefined);
    return name;
  }

  private async capture(): Promise<string | undefined> {
    this.lastPoint = Date.now();
    this.nextPoint = this.lastPoint + this.every;
    const machine = await this.current();
    if (!machine) return undefined;
    const name = `${this.kept.name}-${Date.now().toString(36)}-${++this.taken}`;
    const began = performance.now();
    let point: OciPoint | undefined;
    try {
      await this.gate.command("mark-begin", name);
      point = await this.client.machine.capture(machine, { name, labels: { [FOR]: this.kept.name } });
      const answered = performance.now() - began;
      await this.ready(point);
      await this.gate.command("mark-end", name);
      this.tell({ what: "point", point: name, answered: Math.round(answered), ready: Math.round(performance.now() - began) });
      return name;
    } catch (error) {
      // Most likely the machine was lost meanwhile. The next look will say so.
      await this.gate.command("forget", name).catch(() => undefined);
      if (point) await this.client.point.remove(point).catch(() => undefined);
      this.tell({ what: "no-point", why: reason(error) });
      this.nextPoint = Date.now() + Math.min(this.every, 1000);
      return undefined;
    }
  }

  /** Waits for the point, but not when the machine is lost before it is there. */
  private async ready(point: OciPoint): Promise<void> {
    const waiting = new AbortController();
    const look = async (): Promise<never> => {
      for (;;) {
        await this.quiet(500);
        this.alarmed = false;
        const why = waiting.signal.aborted ? "" : await this.trouble(await (this.running ? this.hold() : this.gate.up()));
        if (why !== undefined) throw new Error(why);
      }
    };
    try {
      await Promise.race([this.client.waitForReady(point, { signal: waiting.signal }), look()]);
    } finally {
      waiting.abort();
      this.alarm?.();
    }
  }

  /** Lets go of points beyond the newest few, and of those that the gate does not know. */
  private async prune(): Promise<void> {
    const { points } = await this.gate.status();
    const names = points.filter((p) => p.ready).map((p) => p.name);
    const wanted = new Set(names.slice(-this.keep));
    // The machine may be dying again, and then the points taken since are of a dying machine.
    if (Date.now() < this.proven.until) wanted.add(this.proven.point);
    for (const name of names) if (!wanted.has(name)) await this.gate.command("forget", name);
    for (const point of await this.points()) {
      if (wanted.has(point.name ?? "")) continue;
      await this.alone();
      await this.client.point.remove(point).catch(() => undefined);
    }
    await this.sweep();
  }

  // --- Recovery ---

  private recover(why: string): Promise<boolean> {
    if (this.recovering) return this.recovering;
    this.recovering = this.atWork(() => this.bringBack(why)).finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }

  /** The gate has to hear from this keeper all the while, or another one would begin as well. */
  private async atWork<T>(work: () => Promise<T>): Promise<T> {
    const beat = setInterval(() => void this.gate.command("hold", this.id).catch(() => undefined), 1000);
    try {
      return await work();
    } finally {
      clearInterval(beat);
    }
  }

  /** Puts the machine as it was at `point` in its place, and takes the gate away with all it knew. */
  async replace(point: OciPoint): Promise<void> {
    await this.stillAtWork();
    await this.atWork(async () => {
      const disks = await this.copies(point);
      await this.stillAtWork();
      const was = await this.clear();
      await this.stillAtWork();
      await this.start(disks, await this.placeFor(point, was));
      await this.stillAtWork();
      await removeMachine(this.client, this.gate.machine.id, "all");
      for (const p of await this.points()) await this.client.point.remove(p);
    }).catch(async (error: unknown) => {
      await this.release();
      throw error;
    });
  }

  /** Before each step that would undo what another keeper did. */
  private async stillAtWork(): Promise<void> {
    const { keeper } = await this.hold();
    if (keeper !== this.id) throw new Error(`keeper ${keeper} is at work`);
  }

  /** Before anything is removed that another keeper may have made. */
  private async alone(): Promise<void> {
    const { keeper } = await this.gate.status();
    if (keeper && keeper !== this.id) throw new Error(`keeper ${keeper} is at work`);
  }

  private async bringBack(why: string): Promise<boolean> {
    this.tell({ what: "lost", why });
    const lostAt = Date.now();
    const clock = stopwatch();
    // The gate lets go of the old machine before anything else can answer at its address.
    const { points, cut } = await this.gate.command("lost", this.id);
    if (cut) this.tell({ what: "cut", why: cut });
    clock.lap("told");
    let attempts = await this.attempts(points);
    let last = "there is no point to go back to";
    let from: NodeName | undefined;
    for (let next = attempts.shift(); next; next = attempts.shift()) {
      const { point, paced } = next;
      const name = point.name ?? "";
      try {
        const disks = this.copies(point);
        disks.catch(() => undefined);
        await this.stillAtWork();
        const was = await this.clear();
        from ??= was;
        clock.lap("cleared");
        const image = await disks;
        clock.lap("copied");
        await this.stillAtWork();
        const to = await this.placeFor(point, was);
        await this.start(image, to);
        clock.lap("started");
        await this.gate.command("restored", name, ...(paced ? ["paced"] : []), "by", this.id);
        // The gate may wait long for a copy to answer, since it cannot know that there is none.
        const status = await this.gate.settled(async () => {
          const phase = (await this.current())?.phase;
          if (phase === undefined || phase === "stopped") throw new Error("the copy was lost before it caught up");
        });
        clock.lap("caught_up");
        if (status.state === "live" || status.state === "suspect") {
          const age = lostAt - takenAt(name);
          this.tell({ what: "recovered", recovery: { why, point: name, paced, ...(from ? { from } : {}), ...(to ? { to } : {}), age, took: clock.laps, gate: status.recovery } });
          this.nextPoint = Date.now();
          this.proven = { point: name, until: this.nextPoint + PROVEN_MS };
          await this.sweep().catch(() => undefined);
          return true;
        }
        last = status.why ?? status.state;
      } catch (error) {
        last = reason(error);
      }
      this.tell({ what: "refused", point: name, paced, why: last });
      const again = await this.gate.command("lost", this.id);
      if (again.cut) {
        // The copies died of a request, and it is gone now. Every point that is left is worth a try again.
        this.tell({ what: "cut", why: again.cut });
        attempts = await this.attempts(again.points);
      }
    }
    // A copy that was refused is of no use to anyone.
    await this.clear().then(() => this.sweep()).catch(() => undefined);
    this.tell({ what: "given-up", why: last });
    return false;
  }

  /** From the newest point to the oldest, and then the newest again at the pace of the original. */
  private async attempts(points: GateStatus["points"]): Promise<{ point: OciPoint; paced: boolean }[]> {
    const stored = new Map((await this.points()).map((p) => [p.name, p]));
    const usable = points.flatMap(({ name, ready }) => (ready && stored.get(name) ? [stored.get(name)!] : [])).reverse();
    return [...usable.map((point) => ({ point, paced: false })), ...usable.slice(0, 1).map((point) => ({ point, paced: true }))];
  }

  /** Removes whatever runs in the machine's place, and says on which worker that was. Its disks stay. */
  private async clear(): Promise<NodeName | undefined> {
    let was: NodeName | undefined;
    for (const machine of await this.client.machine.list({ labels: { [FOR]: this.kept.name } })) {
      was = machine.on;
      await removeMachine(this.client, machine.id);
    }
    return was;
  }

  private async placeFor(point: OciPoint, was: NodeName | undefined): Promise<NodeName | undefined> {
    const gate = await this.client.machine.get(this.gate.machine);
    return place(this.client, point.needs, gate.on, was);
  }

  private async copies(point: OciPoint): Promise<Copies> {
    const labels = { [FOR]: this.kept.name };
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

  private async start({ image, blocks }: Copies, on?: NodeName): Promise<void> {
    const { name, labels, network, nic, ip, egress, names } = this.kept;
    const net = this.client.machine.device.net({ name: nic, network, ip, egress, names });
    for (let tries = 0; ; tries++) {
      try {
        const made = await this.client.machine.create({ name, labels, from: image, devices: [net, ...blocks], ...(on ? { on } : {}) }, WAIT);
        if (!("arrived" in made)) throw new Error("calledOff" in made ? `the copy did not start: ${made.why}` : "someone else changed the copy");
        return;
      } catch (error) {
        // The cluster may take a moment to let the address go.
        if (tries >= 50 || !(failed(error) && error.failure.code === "address-taken")) throw error;
        await this.pause(50);
      }
    }
  }

  private sweep(): Promise<void> {
    return sweep(this.client, this.kept.name, () => this.alone());
  }

  private tell(event: Said<KeeperEvent>): void {
    this.options.tell?.({ at: Date.now(), ...event } as KeeperEvent);
  }
}

/**
 * Removes the disks of copies that are gone, once no point holds them any more. The disk the machine was first made with is not
 * one of them.
 */
async function sweep(client: Client, name: string, first: () => Promise<void>): Promise<void> {
  const labels = { [FOR]: name };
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

/** Takes the gate away again. The machine stays as it is, and clients reach it at its own address. */
export async function unprotect(client: Client, name: string): Promise<void> {
  const labels = { [FOR]: name };
  for (const gate of await client.machine.list({ labels: { [GATE_FOR]: name } })) await removeMachine(client, gate.id, "all");
  for (const point of await client.point.list({ labels })) await client.point.remove(point);
  await sweep(client, name, async () => undefined);
  for (const machine of await client.machine.list({ labels })) {
    const { [FOR]: _, ...rest } = machine.labels ?? {};
    await client.machine.update(machine, { labels: rest });
  }
}

/**
 * For when no point brings the machine back. Restores the newest one as it is, as an ordinary restore
 * does: open connections break, and what happened since that point is lost.
 */
export async function startOver(client: Client, name: string, gate: GateOptions, options: KeeperOptions = {}): Promise<Keeper> {
  const old = await Gate.find(client, name);
  if (!old) throw new Error(`${name} has no gate`);
  const kept = await old.kept();
  const [point] = (await client.point.list({ labels: { [FOR]: name } }))
    .filter((p): p is OciPoint => p.kind === "oci" && p.ready)
    .sort((a, b) => takenAt(b.name ?? "") - takenAt(a.name ?? ""));
  if (!point) throw new Error(`${name} has no point`);
  const keeper = await Keeper.resume(client, name, options);
  await keeper.replace(point);
  return Keeper.protect(client, kept.name, gate, options);
}

async function theOne(client: Client, where: { name: string }, otherwise: string): Promise<OciMachine> {
  const [machine, ...more] = await client.machine.list(where);
  if (!machine) throw new Error(otherwise);
  if (more.length > 0) throw new Error(`${more.length + 1} machines are called ${where.name}`);
  if (machine.kind !== "oci") throw new Error(`${where.name} brings its own system: only machines made from container images are kept`);
  return machine;
}

/**
 * Stops the machine and removes it. A worker that is gone never says that the machine stopped, so nothing here
 * waits to hear that: the cluster lets the machine be removed once it calls the worker dead.
 */
async function removeMachine(client: Client, machine: OciMachine["id"], disks?: "all"): Promise<void> {
  const began = Date.now();
  let asked = 0;
  for (let tries = 0; ; ) {
    try {
      const { phase, wanted } = await client.machine.get(machine);
      // Asked again every second, in case a machine that was just crashing did not take notice.
      if (phase !== "stopped" && (wanted !== "stopped" || Date.now() - asked > 1000)) {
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

/** The time is in the point's name, so that it needs no other place. */
function takenAt(point: string): number {
  return parseInt(point.split("-").at(-2) ?? "0", 36);
}

function stopwatch(): { laps: Record<string, number>; lap(name: string): void } {
  const began = performance.now();
  const laps: Record<string, number> = {};
  return { laps, lap: (name) => void (laps[name] = Math.round(performance.now() - began)) };
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
