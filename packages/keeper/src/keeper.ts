import { randomUUID } from "node:crypto";
import { failed, type Client, type NodeName, type OciMachine, type OciPoint } from "virtax";
import { AT, BARE, FACE, FOR, fromLabels, Gate, GATE_MEMORY, GateLost, HOME, inside, isInPlace, isMasked, netOf, pointName, reason, SPARE_FOR, takenAt, toLabels, type Asked, type GateOptions, type GateStatus, type Kept } from "./gate.js";
import { canGoOn, forgetGate, LogLost, Mirror, nextGate, type MirrorEvent } from "./mirror.js";
import { place } from "./place.js";
import { Room } from "./room.js";
import { isAway, isUnknown, passes, Seat, sweepDisks, type Choose, type Copies } from "./seat.js";
import { closeScenes } from "./scene.js";
import { mask, Second, type SecondEvent } from "./second.js";
import { dismiss, inCluster, type Staff, type StaffEvent } from "./staff.js";
import { setRight, stepIn, takeHalted, unkept, type SteppedIn } from "./step-in.js";

export interface KeeperOptions {
  /** Milliseconds between two points. */
  readonly every?: number;
  /**
   * How long a copy may take to catch up, in milliseconds. Under load a point is taken sooner than `every` says, before
   * there is more to catch up with than that.
   */
  readonly pause?: number;
  /** How many points are kept. An older one is only needed when a newer one cannot be used. */
  readonly keep?: number;
  /**
   * How far back the past of the machine can be looked at, in milliseconds, for which older points stay as well. The
   * gate's memory may hold less than that.
   */
  readonly history?: number;
  /**
   * Keeps a second machine beside the first one, on another worker, that does everything again and takes over when the
   * first one is lost. It takes as much memory and work as the first one.
   */
  readonly standby?: boolean;
  /** Keepers that run in the cluster. Whoever is at work sees to it that they are there. */
  readonly staff?: Staff;
  readonly tell?: (event: KeeperEvent) => void;
}

export interface Recovery {
  readonly why: string;
  readonly point: string;
  readonly paced: boolean;
  /** The second machine took over. It was a copy from `point`, and `age` says how far it was behind. */
  readonly second?: true;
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
  /** The cluster's storage pool is filling up and has `left` bytes for machines to write to. Points are now `every` milliseconds apart. */
  | { readonly what: "little-room"; readonly left: number; readonly every: number }
  | { readonly what: "lost"; readonly why: string }
  | { readonly what: "cut"; readonly why: string }
  | { readonly what: "waiting"; readonly why: string }
  /** The cluster's API does not answer, and then it does again, `took` milliseconds later. What was lost meanwhile is seen only then. */
  | { readonly what: "cluster-away"; readonly why: string }
  | { readonly what: "cluster-back"; readonly took: number }
  /** Another keeper is at work, and this one only if that one goes. */
  | { readonly what: "standing-by"; readonly keeper: string }
  /** Somebody paused the machine. Clients wait until it goes on. */
  | { readonly what: "resting"; readonly phase: "paused" | "hibernated" }
  /** There is no point to go back to yet, and the machine may come to itself. So it is left as it is. */
  | { readonly what: "too-early"; readonly why: string }
  /** The gate's own machine started again without the end of its log. The machine has everything and goes on behind a new one. */
  | { readonly what: "new-log" }
  /** The copy is so far from the gate that it would still need `left` milliseconds, so another one is made that is nearer. */
  | { readonly what: "too-far"; readonly worker: NodeName; readonly round_trip_ms: number; readonly left: number }
  | { readonly what: "refused"; readonly point: string; readonly paced: boolean; readonly why: string }
  | { readonly what: "recovered"; readonly recovery: Recovery }
  | SecondEvent
  /** The gate has the machine's own address now, and the connections that were open. Nobody got an answer for `pause` milliseconds. */
  | ({ readonly what: "stepped-in"; readonly address: string } & Pick<SteppedIn, "point" | "met" | "passing" | "called" | "took" | "pause">)
  /**
   * What was done to the machine from inside since this point is undone, and everybody is still connected. Nothing new was let
   * in for `pause` milliseconds.
   */
  | { readonly what: "healed"; readonly point: string; readonly pause: number; readonly took: number }
  | { readonly what: "given-up"; readonly why: string }
  /** The gate's own machine is lost, and then there is another one, `took` milliseconds later. */
  | { readonly what: "gate-lost"; readonly why: string }
  | { readonly what: "gate-back"; readonly on: NodeName; readonly took: number }
  | MirrorEvent
  | StaffEvent
);

type Said<E> = E extends unknown ? Omit<E, "at"> : never;

/**
 * A copy does the same work in less time, since no client is slow then. This much of it is a careful guess for the first
 * recovery, and each one tells better.
 */
const CAREFUL = 0.6;

/** A machine that lived this long after it came back is not dying of what it was fed. */
const PROVEN_MS = 30_000;

/** Old points are looked for no more often than this. While clients wait for points, there are several each second. */
const PRUNE_MS = 1_000;

/**
 * A point that is still not ready after this long, and after many times as long as the last one took, is given up. The
 * machine may have a lot to write down, so the next one is waited for twice as long.
 */
const NEVER_READY_MS = 30_000;
const MANY_TIMES = 20;
/** The same for the first one, which has all of the machine's memory. */
const FIRST_NEVER_READY_MS = 600_000;

/** With little room in the pool, this much of the log may be newer than the newest point. */
const NEARLY_FULL = 0.7;

/** An address that is free this soon is worth the wait: the machine keeps it then. */
const FREE_SOON_MS = 250;
/** After that much more a machine is where nobody can stop it, on a worker that is gone. */
const FREE_LATER_MS = 1_500;

/** A copy takes in one request after another, and each goes to it and back. When that takes longer than this, distance is what it waits for. */
const FAR_US = 3_000;
/** With longer than this still to go, it is quicker to begin again beside the gate, in milliseconds. */
const TOO_LONG_MS = 10_000;
/** For this long a copy is watched before anything is said of its pace. */
const WATCHED_MS = 1_000;

/** The copy is well, but too far from the gate. That says nothing against its point. */
class TooFar extends Error {}
/** Nobody knows whether its worker is there still. */
class CopyLost extends Error {}

/** The longest pause before something is tried again that the cluster could not do. */
const PASSES_MS = 5_000;

/** So many points, about, are kept of the time that is asked for. A copy may have to catch up with all between two. */
const STEPS = 10;

/** How long a machine from an older point may take to catch up with the one that lives, in milliseconds. */
const UNDO_MS = 600_000;

/** One that is no further behind than this is even with the machine at once when nothing new comes in. */
const NEARLY_MS = 150;

/** How long clients may wait for that. */
const WAY_MS = 1_000;

/** A keeper that is gone without a word, or a machine that was halted or paused, is given this long until the gate has noticed. */
const NOTICED_MS = 5_000;

/** A machine stands still for a moment while a point is taken of it. Only after this long somebody has paused it. */
const PAUSED_MS = 1_000;

/** How long to wait after a point that did not come about, while clients wait for one. */
const REFUSED_MS = 250;

/** How often to look whether somebody said what to do with a machine that no point brought back. */
const GIVEN_UP_MS = 1_000;

/** A gate that takes no commands for this long is not there any more. */
const GATE_ANSWERS_MS = 10_000;

/** What was done to the machine since a point is being undone: a second machine from there is about to take its place. */
interface Undoing {
  readonly number: number;
  readonly point: string;
  readonly began: number;
  at?: string;
  failed?: unknown;
  done?: GateStatus;
}

/** Keeps one machine: takes points of it, sees when it is lost, and brings it back behind its connections. */
export class Keeper {
  private readonly every: number;
  private readonly pauses: number;
  /** How much of the time that the machine worked a copy takes for the same. */
  private pace = CAREFUL;
  /** How long the last point took until it was ready. */
  private tookReady = 0;
  private readonly room: Room;
  /** How many points in a row were not ready in time. */
  private unready = 0;
  /** How many captures in a row came to nothing. */
  private missed = 0;
  private pruned = 0;
  private pruning: Promise<void> | undefined;
  private readonly keep: number;
  private readonly stopping = new AbortController();
  /** Why a look at the machine is due before the next timer. */
  private alarm: (() => void) | undefined;
  private alarmed = false;
  private nextPoint = 0;
  /** Not before then, also when clients wait for one. */
  private barred = 0;
  /** How far the gate's log went at the last look. */
  private logged = 0;
  /** When the newest point was taken, as its name says. */
  private latest = 0;
  private lastPoint = 0;
  private taken = 0;
  /** The point that the machine last came back from, and until when it is kept beside the newest ones. */
  private proven = { point: "", until: 0 };
  private readonly inside = inCluster();
  private readonly id = this.inside ?? randomUUID().slice(0, 8);
  private running = false;
  /** Whoever asks for the machine to be brought back while that is under way waits for the same thing. */
  private recovering: Promise<boolean> | undefined;
  private seat: Seat;
  private readonly second: Second | undefined;
  private readonly wearer: Second;
  /** Machines that are on their way out, also those of a worker that nobody hears of. */
  private readonly leaving = new Map<string, Promise<void>>();
  /** The machine that was let reach others than the gate, or is about to be. */
  private opened: string | undefined;
  private undoing: Undoing | undefined;
  private readonly mirror: Mirror;
  private tending: Promise<void> | undefined;
  private staffing: Promise<void> | undefined;
  /** No second machine is left from an earlier keeper. */
  private isAlone = false;
  /** The gate is another one, and was told nothing yet. */
  private isNew = false;
  /** Workers on which a copy took too long to catch up, for a gate on this one. */
  private far: { readonly gate: NodeName | undefined; readonly workers: Set<NodeName> } = { gate: undefined, workers: new Set() };
  /** Ends when the gate is another one. */
  private watching = new AbortController();
  /** How long to wait before the next try, while the cluster cannot do what is asked. */
  private patience = 0;
  /** Since when its API does not answer. */
  private away: number | undefined;
  /** How the last thing ended that was asked for. The gate may not have heard it. */
  private ended: { readonly number: number; readonly why: string } | undefined;
  /** What was told already, so that it is told once. */
  private gaveUp: string | undefined;
  private leader: string | undefined;
  /** Since when the machine is paused, and until when the gate may not know yet that it goes on. */
  private resting: number | undefined;
  private waking = 0;
  /** It was said that there is no point to go back to yet. */
  private early = false;

  private constructor(
    private readonly client: Client,
    public gate: Gate,
    private kept: Kept,
    private readonly options: KeeperOptions,
  ) {
    this.every = options.every ?? 30_000;
    this.pauses = options.pause ?? 3_000;
    this.keep = Math.max(1, options.keep ?? 3);
    this.room = new Room(client, (left, times) => this.tell({ what: "little-room", left, every: Math.round(this.every * times) }));
    this.seat = new Seat(client, kept);
    this.wearer = new Second(client, () => this.gate, this.id, (event) => this.tell(event));
    this.second = options.standby ? this.wearer : undefined;
    this.mirror = new Mirror(client, kept.name, (event) => this.tell(event));
  }

  /** Puts a gate in front of a running machine, or finds the one that is there, and takes a first point. */
  static async protect(client: Client, name: string, gate: GateOptions, options: KeeperOptions = {}): Promise<Keeper> {
    await setRight(client, name);
    if (await isKept(client, name)) {
      const keeper = await Keeper.resume(client, name, options).catch((error: unknown) => {
        if (!(error instanceof LogLost)) throw error;
      });
      if (keeper) return keeper;
    }
    await forgetGate(client, name);
    const last = await newest(client, name);
    const machine = await theOne(client, { name }, last ? `${name} does not run, and its points are all that is left of it: start over` : `no machine is called ${name}`);
    if (machine.phase !== "running") throw new Error(`${name} is ${machine.phase}`);
    // With more, each has packets of its own to take in, and one connection's may overtake another's.
    if (gate.turns === "queued" && machine.cpus !== 1) throw new Error(`${name} has ${machine.cpus} processors: queued turns need a machine with one`);
    if (gate.turns === "queued" && gate.services?.length) throw new Error("what a service answers would race with queued requests: use strict turns");
    const net = netOf(machine);
    const mounts = machine.devices.flatMap((d) => (d.kind === "block" && !d.boot && d.mountAt ? [[d.name, d.mountAt] as const] : []));
    const { [FACE]: face, ...labels } = machine.labels ?? {};
    // Points that are there already were taken behind an earlier gate, and clients know its address.
    const before = fromLabels(last?.labels);
    const kept: Kept = {
      name,
      labels: { ...labels, [FOR]: name },
      network: net.network,
      nic: net.name,
      ip: net.ip,
      ...(face ? { face } : {}),
      egress: net.egress,
      names: net.names,
      mounts: Object.fromEntries(mounts),
      ...(before?.known && before.gate === face ? { known: before.known } : {}),
    };
    // A copy of a machine that was halted, and nobody has let it speak yet.
    if (last?.labels?.[BARE] && before && isMasked(kept)) await mask(client, `${HOME}/gate`, machine, { ...before, ip: kept.ip }, true);
    const memory = gate.memory ?? GATE_MEMORY;
    // One that a gate stepped in front of before is not at that address any more.
    if (gate.inPlace && !(isMasked(kept) && before?.gate)) {
      const { gate: made, kept: behind, ...stepped } = await stepIn(client, machine, kept, gate, memory);
      const keeper = new Keeper(client, made, behind, options);
      keeper.tell({ what: "stepped-in", address: made.address, ...stepped });
      await keeper.join(stepped.point);
      await keeper.takePoint();
      return keeper;
    }
    await client.machine.update(machine, { labels: { ...machine.labels, [FOR]: name } });
    const address = gate.address ?? before?.gate;
    const made = await place(client, { needs: machine.needs, memory, apart: [machine.on] })
      .then((on) => Gate.create(client, kept, { ...gate, ...(address ? { address } : {}) }, memory, on))
      .catch(async (error: unknown) => {
        // Then there is no gate of this keeper, and the one that is there is another keeper's.
        if (failed(error) && error.failure.code === "address-taken" && (await Gate.find(client, name))) return undefined;
        // Nothing is kept then, and the machine is as it was.
        await forgetGate(client, name).catch(() => undefined);
        await client.machine.update(machine, { labels: machine.labels ?? {} }).catch(() => undefined);
        throw error;
      });
    if (!made) return Keeper.resume(client, name, options);
    const keeper = new Keeper(client, made, { ...kept, gate: made.address }, options);
    keeper.tell({ what: "protected", address: made.address, machine: machine.id });
    await keeper.takePoint();
    return keeper;
  }

  /** The copy that is behind the gate now is the machine. It is brought back from the same point if it does not last. */
  private async join(point: string): Promise<void> {
    try {
      await this.atWork(async () => {
        await this.hold();
        await this.restored(point);
        const { state, why } = await this.insist(() => this.gate.settled(async () => undefined));
        if (state !== "live" && state !== "suspect") throw new Error(why ?? state);
      });
    } catch (error) {
      if (!(await this.recover(reason(error)))) throw error;
    }
  }

  /** Goes on where another keeper stopped. All it has to know is in the cluster and in the gate. */
  static async resume(client: Client, name: string, options: KeeperOptions = {}): Promise<Keeper> {
    const known = await Gate.find(client, name);
    if (!known && !(await canGoOn(client, name))) throw new Error(`${name} has no gate`);
    const gate = known?.mirrored === false ? known : await nextGate(client, name);
    await gate.up();
    return new Keeper(client, gate, { ...(await gate.kept()), gate: gate.address }, options);
  }

  stop(): void {
    this.stopping.abort();
    this.raise();
  }

  /** Has all points tried once more that did not bring the machine back. */
  tryAgain(): Promise<void> {
    return this.gate.tryAgain();
  }

  /**
   * Keeps the machine until it is told to stop, or until no point brings the machine back. Any number of
   * keepers may run for one machine: one is at work, and another takes over seconds after that one is gone.
   * In the cluster it stays there for what somebody asks next, as it would only be started again.
   */
  async run(): Promise<"stopped" | "given-up"> {
    const over = new AbortController();
    const signal = AbortSignal.any([this.stopping.signal, over.signal]);
    void this.listen(signal);
    void this.follow(signal);
    this.running = true;
    try {
      while (!this.stopping.signal.aborted) {
        this.alarmed = false;
        try {
          if (await this.look()) continue;
          if (!this.inside) return "given-up";
          await this.quiet(GIVEN_UP_MS);
        } catch (error) {
          if (error instanceof GateLost) {
            if (!(await this.goOn(error.message))) return "given-up";
          } else if (passes(error)) await this.wait(error);
          else throw error;
        }
      }
      return "stopped";
    } finally {
      this.running = false;
      over.abort();
      await this.release();
    }
  }

  /** Does what is due now. Says whether the machine is still worth keeping. */
  private async look(): Promise<boolean> {
    const status = await this.hold();
    if (status.keeper !== this.id) {
      if (status.keeper && status.keeper !== this.leader) this.tell({ what: "standing-by", keeper: status.keeper });
      this.leader = status.keeper ?? undefined;
      await this.pause(500);
      return true;
    }
    this.leader = this.id;
    // Another keeper's clock may be ahead of this one's, and the newest point has to be the one that looks so.
    for (const { name } of status.points) this.latest = Math.max(this.latest, takenAt(name));
    // A log only grows.
    if (status.log.end < this.logged) this.tell({ what: "new-log" });
    this.logged = status.log.end;
    if (status.log.stuck) {
      // It takes no commands until then, and everybody stays connected.
      await this.wait(`the gate's log cannot be written: ${status.log.stuck}`);
      return true;
    }
    if (this.isNew) {
      // It was made from what was known before a second machine may have taken over.
      await this.gate.keep(this.kept);
      this.isNew = false;
    }
    // Another keeper let a second machine take over, and did not get further.
    if (status.machine !== this.kept.ip && (status.state === "live" || status.state === "suspect")) await this.settle(status.machine);
    this.tend(status);
    this.seeToStaff();
    const why = await this.trouble(status);
    if (why !== undefined) {
      const gaveUp = status.state === "lost" || status.state === "refused" ? await this.gate.givenUp() : undefined;
      if (gaveUp !== undefined) return this.giveUp(gaveUp);
      this.gaveUp = undefined;
      try {
        return await this.recover(why, status);
      } catch (error) {
        if (error instanceof GateLost) throw error;
        // One that was held up for long enough finds another at work, and leaves it to that one.
        if ((await this.hold()).keeper === this.id && !this.stopping.signal.aborted) throw error;
        return true;
      }
    }
    this.patience = 0;
    if (!this.second && !this.undoing && !this.isAlone && this.running) {
      // An earlier keeper had one, or was about to undo something.
      if (status.second) await this.gate.command("leave", "by", this.id);
      await this.seat.clearSecond();
      this.isAlone = true;
    }
    if (status.asked) await this.serve(status.asked);
    if (status.state !== "live" || this.resting !== undefined) {
      // It is paused, or was until just now.
      await this.quiet(200);
      return true;
    }
    if (!this.undoing) this.second?.tend(status, this.seat, this.find);
    const due = this.due(status);
    if (Date.now() >= due) await this.takePoint();
    else if (!this.alarmed) await this.quiet(Math.min(this.undoing ? 50 : 1000, due - Date.now()));
    return true;
  }

  /** Says that this keeper is at work, unless another one is. The answer tells which one it is. */
  private async hold(): Promise<GateStatus> {
    await this.gate.up();
    const status = await this.gate.command("hold", this.id);
    if (this.away !== undefined) {
      this.tell({ what: "cluster-back", took: Date.now() - this.away });
      this.away = undefined;
      this.patience = 0;
    }
    return status;
  }

  /** Does this until an answer comes. Another keeper may be at work by then, so that is looked at first. What is asked for must do no harm twice. */
  private async insist<T>(work: () => Promise<T>): Promise<T> {
    for (let again = false; ; again = true) {
      try {
        if (again) await this.stillAtWork();
        return await work();
      } catch (error) {
        if (!passes(error) || this.stopping.signal.aborted) throw error;
        await this.wait(error);
      }
    }
  }

  /** Tells the gate to do what it must not do twice. If no answer comes, its status says whether it was `done`. */
  private async once(done: (status: GateStatus) => boolean, ...words: string[]): Promise<void> {
    let told = false;
    await this.insist(async () => {
      if (told && done(await this.gate.status())) return;
      told = true;
      await this.gate.command(...words);
    });
  }

  /**
   * Sees to the gate's mirror beside everything else. Clients wait while the mirror is away, also in the middle of a
   * recovery, and nothing here has to wait while a new one is made.
   */
  private tend(status: GateStatus): void {
    if (status.keeper !== this.id || this.tending) return;
    const tending = this.mirror
      .tend(this.gate, status, this.id)
      // What is due stays so, and is tried again. Clients may wait for it, so somebody should know.
      .catch((error: unknown) => void (this.stopping.signal.aborted || this.mirror.complain(reason(error))))
      .finally(() => {
        if (this.tending === tending) this.tending = undefined;
      });
    this.tending = tending;
  }

  private seeToStaff(): void {
    const { staff } = this.options;
    if (!staff) return;
    this.staffing ??= this.seat
      .taken()
      .then((machine) => staff.tend(this.gate.machine, machine, (event) => void (this.stopping.signal.aborted || this.tell(event))))
      .catch(() => undefined)
      .finally(() => (this.staffing = undefined));
  }

  /** The gate's machine is lost. Another one gets its address and the log that the mirror has, and brings the machine back. */
  private async goOn(why: string): Promise<boolean> {
    this.tell({ what: "gate-lost", why });
    const began = Date.now();
    // What was under way for the last gate may never end.
    this.tending = undefined;
    while (!this.stopping.signal.aborted) {
      try {
        this.gate = await nextGate(this.client, this.kept.name);
        this.isNew = true;
        this.logged = 0;
        // It knows nothing of the second machine, whose connections went with the last gate as well.
        this.second?.over();
        this.undoing = undefined;
        this.ended = undefined;
        this.watching.abort();
        this.watching = new AbortController();
        this.patience = 0;
        this.tell({ what: "gate-back", on: this.gate.machine.on, took: Date.now() - began });
        return true;
      } catch (error) {
        if (error instanceof LogLost) {
          this.tell({ what: "given-up", why: error.message });
          return false;
        }
        if (!(error instanceof GateLost) && !passes(error)) throw error;
        await this.wait(error);
      }
    }
    return true;
  }

  private async release(): Promise<void> {
    await this.gate.command("release", this.id).catch(() => undefined);
  }

  /**
   * When the next point is due: at once while clients wait for one, and sooner when a copy would have much to catch up
   * with or when the log fills up, as the gate gives points up once it is full. When the pool has little room, all of that
   * can wait for longer, but for those clients.
   */
  private due({ log, points, held, behind }: GateStatus): number {
    if (held > 0) return this.barred;
    // A machine that is busy with its points has no time for its clients.
    const { times } = this.room;
    if ((behind ?? 0) * this.pace > this.pauses * times) return Math.min(this.nextPoint, this.lastPoint + 4 * this.tookReady);
    const newest = points.findLast((p) => p.ready);
    // How much of the log is newer than that.
    const since = newest ? (log.bytes * (log.end - newest.low)) / Math.max(1, log.end - log.first) : Infinity;
    const soon = since > (times > 1 ? NEARLY_FULL * log.limit : log.limit / (this.keep + 1));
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
  private async listen(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const status of this.gate.changes(AbortSignal.any([signal, this.watching.signal]))) {
          if (status.state !== "live" || status.held > 0) this.raise();
        }
      } catch {
        // The gate or the way to it is gone for now. The loop below looks once a second by itself.
      }
      await this.pause(200);
    }
  }

  private async follow(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      try {
        for await (const event of this.client.events.watch({ signal })) {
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
    const machine = await this.seat.taken();
    if (machine && this.kept.face && this.opened !== machine.id) void this.open(machine);
    if (machine?.phase === "paused" || machine?.phase === "hibernated") {
      this.rest(machine.phase);
      return undefined;
    }
    this.resting = undefined;
    switch (status.state) {
      case "live":
        this.waking = 0;
        this.early = false;
        if (!machine) return "the machine was removed";
        return machine.phase === "stopped" ? "the machine stopped" : undefined;
      case "suspect":
        if (machine?.phase === "running" && Date.now() < this.waking) return undefined;
        if (machine?.phase === "running" && status.passes) {
          if (!this.early) this.tell({ what: "too-early", why: status.why ?? "the machine is not itself" });
          this.early = true;
          return undefined;
        }
        return status.why ?? "the machine is not itself";
      case "lost":
        return status.why ?? "it was lost before this keeper looked";
      case "refused":
        return status.why ?? "the last copy was refused";
      default:
        return "a recovery was cut short";
    }
  }

  /** It stands still, and nothing is wrong with it. */
  private rest(phase: "paused" | "hibernated"): void {
    const now = Date.now();
    this.resting ??= now;
    if (now - this.resting < PAUSED_MS) return;
    if (this.waking < this.resting) this.tell({ what: "resting", phase });
    this.waking = now + NOTICED_MS;
  }

  /**
   * Goes back to right before the last request that holds a text, or what came in at a place, as if nothing had happened since. All
   * connections break. What services were asked since stays done. The keeper that is at work, here or
   * elsewhere, brings the machine back. If none is, this one does.
   */
  async rewind(to: string | { readonly place: number }): Promise<boolean> {
    const words = typeof to === "string" ? [Buffer.from(to).toString("hex")] : ["at", String(to.place)];
    await this.gate.command("rewind", ...words).catch((error: unknown) => {
      // Once more, it would go back further.
      throw isUnknown(error) ? new Error(`nobody knows whether it goes back, so look at it before you ask again: ${reason(error)}`, { cause: error }) : error;
    });
    let told = false;
    this.raise();
    for (const end = Date.now() + 60_000; Date.now() < end; await this.pause(50)) {
      const status = await this.heard(async () => {
        // What was given up is worth a try again from there.
        if (!told) await this.tryAgain();
        told = true;
        return this.running ? this.gate.status() : this.hold();
      });
      if (!status) continue;
      const { state, keeper } = status;
      if (state === "live") return true;
      if (this.running && keeper === this.id && this.recovering) return this.recovering;
      if (this.running || keeper !== this.id) continue;
      return this.recover(`it goes back to before ${typeof to === "string" ? `"${to}"` : `input ${to.place}`}`).finally(() => this.release());
    }
    return false;
  }

  /** Takes a point now. The keeper that is at work, here or elsewhere, does it. If none is, this one does. */
  point(): Promise<void> {
    return this.ask("point");
  }

  /**
   * Undoes what was done to the machine from inside since this point, such as by a shell in it, and leaves all that clients
   * did. A second machine from that point catches up beside the one that lives, and takes its place once it has said every byte that
   * clients were told. So nobody loses a connection or a write. It does not if clients were told of the change: then the
   * machine goes on as it is, and only `rewind` is left.
   */
  async heal(point: string): Promise<void> {
    await this.ask(`heal ${point}`);
  }

  private async ask(what: string): Promise<void> {
    const number = (await this.gate.command("ask", ...what.split(" "))).asked?.number;
    try {
      for (;;) {
        const status = await this.heard(() => (this.running ? this.gate.status() : this.hold()));
        if (!status) continue;
        if (status.did?.number === number) {
          if (status.did?.why) throw new Error(status.did.why);
          break;
        }
        if (status.asked?.number !== number) throw new Error("the gate was lost meanwhile, and nobody knows whether it was done");
        if (this.running || status.keeper !== this.id) await this.pause(100);
        else if ((await this.heard(() => this.look())) === false) throw new Error("the machine cannot be brought back");
      }
      // Nobody comes after this one to finish it.
      const machine = this.running || !this.kept.face ? undefined : await this.seat.taken();
      if (machine && this.opened !== machine.id) await this.open(machine);
    } finally {
      if (!this.running) await this.release();
    }
  }

  /** Nothing if no answer came. Whoever asks then asks again after a while. */
  private async heard<T>(question: () => Promise<T>): Promise<T | undefined> {
    try {
      return await question();
    } catch (error) {
      if (!isUnknown(error)) throw error;
      await this.wait(error);
      return undefined;
    }
  }

  // --- What others ask for ---

  /** Who cannot do it beside this keeper asks for it through the gate, and hears there how it ended. */
  private async serve({ number, what }: Asked): Promise<void> {
    const [word, point = ""] = what.split(" ");
    if (this.ended?.number !== number) {
      let why = "";
      try {
        if (word === "point") why = (await this.takePoint()) ? "" : "no point can be taken just now";
        else if (word !== "heal") why = `no keeper knows how to do that: ${what}`;
        else if (!(await this.undo(number, point))) return;
      } catch (error) {
        if (error instanceof GateLost || isUnknown(error)) throw error;
        why = reason(error);
      }
      this.ended = { number, why };
    }
    const { why } = this.ended;
    if ((await this.hold()).keeper !== this.id) return;
    await this.gate.command("did", String(number), ...(why ? [Buffer.from(why).toString("hex")] : []), "by", this.id);
  }

  /** Says whether it is done. Until then everything else goes on: points are taken, and the machine may be lost. */
  private async undo(number: number, point: string): Promise<boolean> {
    if (this.undoing?.number !== number) {
      await this.gate.command("pin", point, String(UNDO_MS / 1000));
      const undoing: Undoing = (this.undoing = { number, point, began: Date.now() });
      void this.wearer.instead(point, this.seat, this.find).then((at) => (undoing.at = at), (error: unknown) => (undoing.failed = error));
      return false;
    }
    const undoing = this.undoing;
    try {
      const done = undoing.done ?? (await this.makeWay(undoing));
      if (!done) return false;
      this.tell({ what: "healed", point, pause: done.recovery.down_ms, took: Date.now() - undoing.began });
      // No point holds what the machine is now.
      this.nextPoint = Date.now();
    } catch (error) {
      if (undoing.failed) await this.seat.clearSecond().catch(() => undefined);
      throw error;
    } finally {
      if (undoing.done || undoing.failed) {
        this.undoing = undefined;
        this.second?.over();
        await this.gate.command("pin", point, "0").catch(() => undefined);
      }
    }
    return true;
  }

  /** Lets the machine make way for the one from the older point, once that is nearly even with it. */
  private async makeWay(undoing: Undoing): Promise<GateStatus | undefined> {
    const { at, began } = undoing;
    try {
      if (undoing.failed) throw undoing.failed;
      if (!at) return undefined;
      const { second, second_why } = await this.gate.status();
      if (second?.at !== at) throw new Error(second_why ?? "the machine was lost meanwhile");
      if (second.state !== "following" || second.late > NEARLY_MS) {
        if (Date.now() - began > UNDO_MS) throw new Error("the machine from that point does not catch up with this one");
        return undefined;
      }
      return await this.atWork(async () => {
        await this.once((s) => s.machine === at || !s.second, "change-over", String(WAY_MS), "by", this.id);
        for (;;) {
          const status = await this.insist(() => this.gate.status());
          if (status.machine === at && (status.state === "live" || status.state === "suspect")) {
            await this.insist(() => this.settle(at));
            return (undoing.done = status);
          }
          if (status.machine !== at && !status.second) throw new Error(status.second_why ?? "the machine was lost meanwhile");
          if (status.state === "lost" || status.state === "refused") throw new Error(status.why ?? "the machine was lost meanwhile");
          await this.pause(10);
        }
      });
    } catch (error) {
      // If only no answer came, the one from the older point still catches up.
      if (error === undoing.failed || !isUnknown(error)) undoing.failed = error;
      throw error;
    }
  }

  // --- Points ---

  private readonly find = async (name: string): Promise<OciPoint | undefined> => (await this.points()).find((p) => p.name === name);

  private points(): Promise<OciPoint[]> {
    return this.client.point.list({ labels: { [FOR]: this.kept.name } }) as Promise<OciPoint[]>;
  }

  async takePoint(): Promise<string | undefined> {
    const name = await this.atWork(() => this.capture());
    if (!this.running) await this.release();
    // What is left over now goes the next time. The new point is good either way, and somebody may wait for the one
    // after it.
    if (name && (!this.running || Date.now() - this.pruned >= PRUNE_MS)) {
      this.pruned = Date.now();
      this.pruning ??= this.prune().catch(() => undefined).finally(() => (this.pruning = undefined));
      if (!this.running) await this.pruning;
    }
    return name;
  }

  private async capture(): Promise<string | undefined> {
    this.lastPoint = Date.now();
    this.nextPoint = this.lastPoint + this.every * this.room.times;
    const machine = await this.seat.taken();
    if (!machine) return undefined;
    const name = pointName(this.kept.name, ++this.taken, this.latest);
    this.latest = takenAt(name);
    const began = performance.now();
    let point: OciPoint | undefined;
    try {
      await this.gate.command("mark-begin", name);
      point = await this.client.machine.capture(machine, { name, labels: { ...toLabels(this.kept), [FOR]: this.kept.name, [AT]: this.kept.ip } });
      const answered = performance.now() - began;
      await this.ready(point);
      await this.gate.command("mark-end", name);
      this.tookReady = Math.round(performance.now() - began);
      this.unready = 0;
      this.missed = 0;
      this.tell({ what: "point", point: name, answered: Math.round(answered), ready: this.tookReady });
      return name;
    } catch (error) {
      // Most likely the machine was lost meanwhile. The next look will say so. Somebody may have been told what only this
      // point holds, if the gate counts it already. If it cannot be asked, the point goes when it can and does not know it.
      const known = await this.gate.status().then(({ points }) => points.find((p) => p.name === name)?.ready ?? false, () => undefined);
      if (known) return name;
      if (known === false) {
        await this.gate.command("forget", name).catch(() => undefined);
        if (point) await this.client.point.remove(point).catch(() => undefined);
      }
      this.tell({ what: "no-point", why: reason(error) });
      // Each try takes room in the pool, also one that came to nothing.
      this.nextPoint = Date.now() + Math.min(this.every * this.room.times, 1000 * 2 ** Math.min(this.missed++, 10));
      this.barred = Date.now() + Math.min(this.every, REFUSED_MS);
      return undefined;
    } finally {
      this.room.look();
    }
  }

  /** Waits for the point, but not for ever, and not when the machine is lost before it is there. */
  private async ready(point: OciPoint): Promise<void> {
    const waiting = new AbortController();
    const once = this.tookReady ? Math.max(NEVER_READY_MS, MANY_TIMES * this.tookReady) : FIRST_NEVER_READY_MS;
    const [began, longest] = [Date.now(), once * 2 ** this.unready];
    const look = async (): Promise<never> => {
      for (;;) {
        await this.quiet(500);
        this.alarmed = false;
        const why = waiting.signal.aborted ? "" : await this.trouble(await (this.running ? this.hold() : this.gate.up()));
        if (why !== undefined) throw new Error(why);
        if (Date.now() - began > longest) {
          this.unready++;
          throw new Error(`it was not ready after ${Math.round(longest / 1000)} s`);
        }
      }
    };
    try {
      await Promise.race([this.client.waitForReady(point, { signal: waiting.signal }), look()]);
    } finally {
      waiting.abort();
      this.alarm?.();
    }
  }

  /**
   * Lets go of points beyond the newest few, and of those that the gate does not know. The next point may be under way
   * meanwhile, and a recovery may begin.
   */
  private async prune(): Promise<void> {
    const alone = async () => {
      if (this.recovering) throw new Error("a recovery needs what is there");
      await this.alone();
    };
    const { points, pinned } = await this.gate.status();
    const names = points.filter((p) => p.ready).map((p) => p.name);
    const newest = takenAt(names.at(-1) ?? "");
    const wanted = new Set([...names.slice(-this.keep), ...pinned, ...this.past(names)]);
    // The machine may be dying again, and then the points taken since are of a dying machine.
    if (Date.now() < this.proven.until) wanted.add(this.proven.point);
    if (this.wearer.from) wanted.add(this.wearer.from);
    for (const name of names) {
      if (wanted.has(name)) continue;
      await alone();
      // Somebody may have begun to look at it just now.
      if ((await this.gate.command("forget", name)).pinned.includes(name)) wanted.add(name);
    }
    for (const point of await this.points()) {
      if (wanted.has(point.name ?? "") || takenAt(point.name ?? "") > newest) continue;
      await alone();
      await this.client.point.remove(point).catch(() => undefined);
    }
    await alone();
    await this.sweep(alone);
  }

  /** The points that reach back as far as was asked, and no more of them than it takes. */
  private past(names: readonly string[]): string[] {
    const back = this.options.history ?? 0;
    if (back <= 0) return [];
    const kept: string[] = [];
    const since = Date.now() - back;
    // The newest one that is old enough, and after it one for each step.
    const first = Math.max(0, names.findLastIndex((name) => takenAt(name) <= since));
    for (const name of names.slice(first)) {
      const last = kept.at(-1);
      if (last === undefined || takenAt(name) - takenAt(last) >= back / STEPS) kept.push(name);
    }
    return kept;
  }

  // --- Recovery ---

  private recover(why: string, status?: GateStatus): Promise<boolean> {
    if (this.recovering) return this.recovering;
    this.recovering = this.atWork(async () => (await this.takeOver(why, status)) || (await this.bringBack(why))).finally(() => {
      this.recovering = undefined;
    });
    return this.recovering;
  }

  /** The gate has to hear from this keeper all the while, or another one would begin as well. */
  private async atWork<T>(work: () => Promise<T>): Promise<T> {
    const beat = setInterval(() => void this.gate.command("hold", this.id).then((status) => this.tend(status), () => undefined), 1000);
    try {
      return await work();
    } finally {
      clearInterval(beat);
    }
  }

  /**
   * Puts the machine as it was at `point` in its place, and takes the gate away with all it knew. The points stay
   * until a new gate has one of its own: they are the way back if that fails.
   */
  async replace(point: OciPoint): Promise<void> {
    await this.stillAtWork();
    await this.atWork(async () => {
      const disks = await this.seat.copies(point);
      await this.stillAtWork();
      const was = await this.seat.clear();
      await this.stillAtWork();
      await this.seat.start(disks, this.placeFor(point, was));
      await this.stillAtWork();
      await forgetGate(this.client, this.kept.name);
    }).catch(async (error: unknown) => {
      await this.release();
      throw error;
    });
  }

  /**
   * Takes the gate away, and gives the machine the address that it has. It does so only while all is well, and if it fails
   * before the gate is gone, that one goes on as it was. `alone` is done before this keeper is at work, and sends the others away.
   */
  async giveBack(alone: () => Promise<void>): Promise<void> {
    await this.lives();
    await alone();
    for (const end = Date.now() + NOTICED_MS; Date.now() < end && (await this.hold()).keeper !== this.id; ) await this.pause(100);
    await this.stillAtWork();
    await this.atWork(async () => {
      const at = await this.lives();
      if (at !== this.kept.ip) await this.settle(at);
      const machine = await this.seat.taken();
      if (!machine) throw new Error(`the gate's machine is at ${at}, and none of ${this.kept.name} is there`);
      await goHome(this.client, this.kept, machine, () => this.stillAtWork());
    }).catch(async (error: unknown) => {
      // If the gate is still there, it hears the machine again in a moment.
      await this.lives().catch(() => undefined);
      await this.release();
      throw error;
    });
  }

  /** Where the machine is that the gate counts on, if that one is well. */
  private async lives(): Promise<string> {
    let status = await this.gate.status();
    if (status.state === "suspect") {
      // Whoever wanted to take the gate away before may have died over it, and left the machine halted.
      const machine = await new Seat(this.client, this.at(status.machine)).taken();
      if (machine) await inside(this.client, machine, ["go-on"]).catch(() => undefined);
      for (const end = Date.now() + NOTICED_MS; Date.now() < end && status.state === "suspect"; await this.pause(50)) status = await this.gate.status();
    }
    if (status.state !== "live") throw new Error(`all that clients were told may not be in a machine just now, so the gate stays: it is ${status.state}${status.why ? `, as ${status.why}` : ""}. Keep it until it is live, or start over`);
    return status.machine;
  }

  /** Whether there is a point that the machine can be brought back from. */
  async hasPoint(): Promise<boolean> {
    return (await this.gate.status()).points.some((p) => p.ready);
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

  /**
   * Gives the second machine the place of the first one. It did all that one did, so there is nothing to make and little
   * to catch up with. Says whether it is the machine now. If not, the points are still there.
   */
  private async takeOver(why: string, status: GateStatus | undefined): Promise<boolean> {
    this.tell({ what: "lost", why });
    const second = status?.second;
    if (second?.state !== "following") return false;
    const clock = stopwatch();
    try {
      await this.once((s) => s.machine === second.at, "take-over", "by", this.id);
      clock.lap("told");
      const end = await this.insist(() => this.gate.settled(async () => undefined));
      if (end.state !== "live" && end.state !== "suspect") throw new Error(end.why ?? end.state);
      clock.lap("caught_up");
      const from = (await this.seat.taken().catch(() => undefined))?.on;
      const to = (await this.insist(() => this.settle(second.at)))?.on;
      if (this.undoing?.at === second.at) {
        // It was about to take this place anyway. What is to be undone is in the newer points.
        for (const { name } of end.points.slice(end.points.findIndex((p) => p.name === second.point) + 1)) {
          await this.insist(() => this.gate.command("pin", name, "0"));
          await this.insist(() => this.gate.command("forget", name));
        }
        this.undoing.done = end;
      }
      const recovery = { why, point: second.point, paced: false, second: true, ...(from ? { from } : {}), ...(to ? { to } : {}), age: second.late, took: clock.laps, gate: end.recovery } as const;
      this.tell({ what: "recovered", recovery });
      this.nextPoint = Date.now();
      return true;
    } catch (error) {
      this.tell({ what: "second-gone", why: reason(error) });
      return false;
    } finally {
      this.second?.over();
    }
  }

  /** The machine is at this address from now on. */
  private async settle(ip: string): Promise<OciMachine | undefined> {
    const next = this.at(ip);
    const machine = await new Seat(this.client, next).take(ip);
    await this.moveTo(ip);
    return machine;
  }

  private at(ip: string): Kept {
    return { ...this.kept, face: this.kept.face ?? this.kept.ip, ip };
  }

  private async moveTo(ip: string): Promise<void> {
    if (ip === this.kept.ip) return;
    const next = this.at(ip);
    // This comes first. If nobody knows whether it was written, it is not known here either, and done again.
    await this.gate.keep(next);
    this.kept = next;
    this.seat = new Seat(this.client, next);
  }

  /**
   * Once nothing is left of the first machine, the second one may reach others than the gate as well. That one may have
   * the address of a machine before the first one, and then it has no other than that.
   */
  private async open(machine: OciMachine): Promise<void> {
    this.opened = machine.id;
    try {
      await this.seat.clearOthers();
      await this.wearer.wear(machine, this.kept, true);
    } catch {
      // The next look tries again.
      if (this.opened === machine.id) this.opened = undefined;
    }
  }

  private async bringBack(why: string): Promise<boolean> {
    const lostAt = Date.now();
    const clock = stopwatch();
    // The gate lets go of the old machine before anything else can answer at its address.
    const { points, cut, behind } = await this.gate.command("lost", this.id);
    const newest = points.findLast((p) => p.ready)?.name;
    if (cut) this.tell({ what: "cut", why: cut });
    clock.lap("told");
    let attempts = await this.insist(() => this.attempts(points));
    const hopeless = attempts.length === 0;
    let last = `${why}, and there is no point to go back to`;
    let from: NodeName | undefined;
    /** Workers that went silent with what they had. The cluster may take half a minute to say so. */
    const silent = new Set<NodeName>();
    for (let next = attempts.shift(); next; next = attempts.shift()) {
      const { point, paced } = next;
      const name = point.name ?? "";
      let to: NodeName | undefined;
      try {
        const disks = this.seat.copies(point);
        disks.catch(() => undefined);
        await this.stillAtWork();
        // One that was a second machine once has its own address, and each of its points as well.
        const home = point.labels?.[AT] ?? this.kept.ip;
        const { was, free } = await this.seat.vacate(home, this.leaving);
        if (!from && was) silent.add((from = was));
        const away = await this.elsewhere(point, was ?? from, free, silent);
        clock.lap("cleared");
        const image = await disks;
        clock.lap("copied");
        await this.stillAtWork();
        if (away) to = await this.startAway(image, away);
        else {
          await this.gate.command("expect", home, "by", this.id);
          await this.moveTo(home);
          to = await this.seat.start(image, this.placeFor(point, was ?? from));
          const copy = point.labels?.[BARE] ? await this.seat.taken() : undefined;
          if (copy) await this.wearer.wear(copy, this.kept, true);
        }
        clock.lap("started");
        await this.restored(name, ...(paced ? ["paced"] : []));
        // The gate may wait long for a copy to answer, since it cannot know that there is none.
        const tooFar = paced ? () => undefined : this.watchPace();
        const look = async (status: GateStatus) => {
          const copy = await this.seat.taken();
          if (copy?.phase === undefined || copy.phase === "stopped") throw new CopyLost("the copy was lost before it caught up");
          const left = tooFar(status);
          if (left !== undefined && copy.on) await this.goNearer(point, copy.on, status, left);
        };
        const status = await this.insist(() => this.gate.settled(look));
        clock.lap("caught_up");
        if (status.state === "live" || status.state === "suspect") {
          const age = lostAt - takenAt(name);
          this.tell({ what: "recovered", recovery: { why, point: name, paced, ...(from ? { from } : {}), ...(to ? { to } : {}), age, took: clock.laps, gate: status.recovery } });
          this.patience = 0;
          // A short one says more about how the copy began than about its pace.
          if (name === newest && !paced && (behind ?? 0) > 1000) this.pace = Math.min(1.5, Math.max(0.1, status.recovery.replay_ms / behind!));
          this.nextPoint = Date.now();
          this.proven = { point: name, until: this.nextPoint + PROVEN_MS };
          await this.sweep().catch(() => undefined);
          return true;
        }
        last = status.why ?? status.state;
        this.tell({ what: "refused", point: name, paced, why: last });
      } catch (error) {
        if (error instanceof GateLost) throw error;
        last = reason(error);
        if (error instanceof CopyLost && to) silent.add(to);
        if (error instanceof TooFar) attempts.unshift(next);
        else if (passes(error)) {
          attempts.unshift(next);
          await this.wait(error);
          if (this.stopping.signal.aborted) throw error;
        } else this.tell({ what: "refused", point: name, paced, why: last });
      }
      const again = await this.insist(() => this.gate.command("lost", this.id));
      if (again.cut) {
        // The copies died of a request, and it is gone now. Every point that is left is worth a try again.
        this.tell({ what: "cut", why: again.cut });
        attempts = await this.insist(() => this.attempts(again.points));
      }
    }
    // A copy that was refused is of no use to anyone. But if there was nothing to make one from, what is there is the
    // machine itself, and all that is left of it.
    if (!hopeless) await this.seat.clear().then(() => this.sweep()).catch(() => undefined);
    this.giveUp(last);
    await this.insist(() => this.gate.giveUp(last));
    return false;
  }

  /** Tells the gate that a copy from this point is in the machine's place. */
  private async restored(...point: string[]): Promise<void> {
    await this.gate.command("restored", ...point, "at", this.kept.ip, "by", this.id).catch(async (error: unknown) => {
      if (!isUnknown(error)) throw error;
      const { state } = await this.insist(() => this.gate.status());
      // It may have refused this one, or an earlier one. It is never asked twice about the same copy, so it gets another one.
      if (state === "lost" || state === "refused") throw error;
    });
  }

  /** That is how it stays until somebody says what to do. */
  private giveUp(why: string): false {
    if (this.gaveUp !== why) this.tell({ what: "given-up", why });
    this.gaveUp = why;
    return false;
  }

  /**
   * Where a copy can go that does not wait for the address of the lost machine. Nowhere if that is free in a moment, or
   * if there is no room, and then this waits until it is free.
   */
  private async elsewhere(point: OciPoint, was: NodeName | undefined, free: Promise<void>, silent: ReadonlySet<NodeName>): Promise<Choose | undefined> {
    const within = (ms: number) => Promise.race([free.then(() => true), this.pause(ms).then(() => false)]);
    if (await within(FREE_SOON_MS)) return undefined;
    const gate = await this.client.machine.get(this.gate.machine);
    // The gate is there as well, so that worker is alive. Of any other one nobody can say so before the cluster does.
    const not = [...silent].filter((worker) => worker !== gate.on);
    const wish = this.wish(point, gate.on);
    const others: Choose = (full) => place(this.client, { ...wish, ...(was === gate.on ? { rather: was } : {}), full: new Set([...full, ...not]) });
    if (was === gate.on) return others;
    const next = await others(new Set());
    if (next && (next !== gate.on || wish.far.size > 0)) return others;
    if (await within(FREE_LATER_MS)) return undefined;
    if (next) return others;
    await free;
    return undefined;
  }

  /** Starts the copy at an address that nobody had. Its kernel lets it go on as the machine that it was. */
  private async startAway(copies: Copies, choose: Choose): Promise<NodeName | undefined> {
    const made = await this.seat.startSecond(copies, choose);
    const at = netOf(made).ip;
    await this.gate.command("expect", at, "by", this.id);
    await this.wearer.wear(made, this.at(at));
    await this.stillAtWork();
    await this.settle(at);
    return made.on;
  }

  /** From the newest point to the oldest, and then the newest again at the pace of the original. */
  private async attempts(points: GateStatus["points"]): Promise<{ point: OciPoint; paced: boolean }[]> {
    const stored = new Map((await this.points()).map((p) => [p.name, p]));
    const usable = points.flatMap(({ name, ready }) => (ready && stored.get(name) ? [stored.get(name)!] : [])).reverse();
    return [...usable.map((point) => ({ point, paced: false })), ...usable.slice(0, 1).map((point) => ({ point, paced: true }))];
  }

  /** What the cluster cannot do now it may do soon, and clients wait. So no point is given up for that, however long it takes. */
  private async wait(error: unknown): Promise<void> {
    if (isAway(error)) {
      if (this.away === undefined) this.tell({ what: "cluster-away", why: reason(error) });
      this.away ??= Date.now();
    } else {
      if (this.patience === 0) this.tell({ what: "waiting", why: reason(error) });
      await this.sweep().catch(() => undefined);
    }
    this.patience = Math.min(PASSES_MS, this.patience * 2 + 250);
    // Without a connection to the cluster, nothing else may be left that keeps this program from ending.
    await new Promise((r) => setTimeout(r, this.patience));
  }

  private placeFor(point: OciPoint, was: NodeName | undefined) {
    return async (full: ReadonlySet<NodeName>): Promise<NodeName | undefined> => {
      const gate = await this.client.machine.get(this.gate.machine);
      return place(this.client, { ...this.wish(point, gate.on), rather: was, full });
    };
  }

  private wish(point: OciPoint, gate: NodeName | undefined) {
    if (this.far.gate !== gate) this.far = { gate, workers: new Set() };
    return { needs: point.needs, memory: point.shape.memory, apart: gate ? [gate] : [], far: this.far.workers };
  }

  /** Says how much longer a copy needs, in milliseconds, once that is too long and it is distance that it waits for. */
  private watchPace(): (status: GateStatus) => number | undefined {
    let first: { readonly at: number; readonly cursor: number } | undefined;
    return ({ state, log, recovery }) => {
      if (state !== "replaying" || (recovery.round_trip_us ?? 0) < FAR_US) return undefined;
      first ??= { at: Date.now(), cursor: log.cursor };
      const took = Date.now() - first.at;
      if (took < WATCHED_MS) return undefined;
      const left = ((log.end - log.cursor) * took) / Math.max(1, log.cursor - first.cursor);
      return left > TOO_LONG_MS ? Math.round(left) : undefined;
    };
  }

  /** Gives up a copy on this worker for one that is nearer, if there is room for it. */
  private async goNearer(point: OciPoint, worker: NodeName, { recovery }: GateStatus, left: number): Promise<void> {
    const gate = await this.client.machine.get(this.gate.machine);
    const wish = this.wish(point, gate.on);
    if (worker === gate.on || wish.far.has(worker)) return;
    wish.far.add(worker);
    const next = await place(this.client, wish);
    if (!next || wish.far.has(next)) return;
    this.tell({ what: "too-far", worker, round_trip_ms: (recovery.round_trip_us ?? 0) / 1000, left });
    throw new TooFar(`${worker} is too far from the gate`);
  }

  private async sweep(alone = () => this.alone()): Promise<void> {
    // The disks of a machine that is just being made look like nobody's.
    if (!this.wearer.busy) await this.seat.sweep(alone);
  }

  private tell(event: Said<KeeperEvent>): void {
    this.options.tell?.({ at: Date.now(), ...event } as KeeperEvent);
  }
}

/** The machine that runs in this place, if there is one. */
async function runs(client: Client, name: string): Promise<OciMachine | undefined> {
  return (await running(client, name))[0];
}

/** All of them: one whose place another one took may still be there. A worker that is gone cannot say that its machines are gone too. */
async function running(client: Client, name: string): Promise<OciMachine[]> {
  const gone = new Set((await client.node.list({ kind: "worker" })).filter((w) => w.health === "dead").map((w) => w.name));
  const machines = await client.machine.list({ labels: { [FOR]: name } });
  return machines.filter((m): m is OciMachine => m.kind === "oci" && m.phase !== "stopped" && !gone.has(m.on));
}

/** Whether the machine has a gate that can go on, or a mirror that the next one can be made from. */
export async function isKept(client: Client, name: string): Promise<boolean> {
  const gate = await Gate.find(client, name);
  return (gate !== undefined && !(await gate.gone()) && (await gate.complete())) || canGoOn(client, name);
}

/**
 * Takes the gate away again. The machine stays as it is, and clients reach it at its own address, also if the gate had
 * that one meanwhile. Then it has to be well, unless `evenIfLost` says otherwise: what clients were told is nowhere else.
 * While no machine is there, its points are all that is left of it, so they go only if `evenIfLost` says so.
 */
export async function unprotect(client: Client, name: string, { evenIfLost = false } = {}): Promise<void> {
  await setRight(client, name);
  const labels = { [FOR]: name };
  const points = await client.point.list({ labels });
  const machine = await runs(client, name);
  if (!evenIfLost && points.length > 0 && !machine)
    throw new Error(`${name} does not run, and its ${points.length} points are all that is left of it: start over, or say that they may go too`);
  const kept = fromLabels((await newest(client, name))?.labels);
  if (machine && kept && isInPlace(kept)) await giveBack(client, kept, evenIfLost);
  // They would bring back what goes here.
  await dismiss(client, name);
  const gate = evenIfLost ? undefined : await Gate.find(client, name);
  const keeper = gate && (await atWorkStill(gate));
  if (keeper) throw new Error(`keeper ${keeper} is at work: stop it first`);
  await forgetGate(client, name);
  await sweepDisks(client, { [SPARE_FOR]: name });
  for (const point of await client.point.list({ labels })) await client.point.remove(point);
  await new Seat(client, { name } as Kept).clearSecond();
  await new Seat(client, { name } as Kept).sweep();
  await closeScenes(client, name);
  for (const machine of await client.machine.list({ labels })) await client.machine.update(machine, { labels: unkept({ labels: machine.labels ?? {} }) });
}

/** The machine gets the address back that the gate has. */
async function giveBack(client: Client, kept: Kept, evenIfLost: boolean): Promise<void> {
  const { name } = kept;
  const alone = () => dismiss(client, name);
  if (await isKept(client, name)) {
    try {
      await (await Keeper.resume(client, name)).giveBack(alone);
      return;
    } catch (error) {
      if (!evenIfLost) throw error;
    }
  }
  await alone();
  // No gate passes anything on, so the machine has all there is. An earlier try may have got so far.
  const machines = await running(client, name);
  const machine = machines.find((m) => netOf(m).ip === kept.ip) ?? machines[0];
  if (!machine) throw new Error(`${name} does not run any more: start over`);
  const { ip } = netOf(machine);
  await (ip === kept.gate ? takeOff(client, name, machine) : goHome(client, { ...kept, ip }, machine));
}

/**
 * Puts a copy of the machine at the gate's address, in the place of both. Nobody is told anything after the point that it is
 * made from: the machine is halted before that, and speaks again only as the copy. `sure` is done right before the gate goes.
 */
async function goHome(client: Client, kept: Kept, machine: OciMachine, sure = async (): Promise<void> => undefined): Promise<void> {
  const { face: _, known = [], ...rest } = kept;
  const seat = new Seat(client, { ...rest, ip: kept.gate!, names: known });
  const name = pointName(kept.name, 0);
  const labels = { ...toLabels(kept), [FOR]: kept.name, [AT]: kept.ip, [BARE]: "yes" };
  const taken = await takeHalted(client, machine, seat, { name, labels })
    .then(async (taken) => (await sure(), taken))
    .catch(async (error: unknown) => {
      await inside(client, machine, ["go-on"]).catch(() => undefined);
      for (const point of await client.point.list({ labels: { [FOR]: kept.name } })) if (point.name === name) await client.point.remove(point).catch(() => undefined);
      await seat.sweep().catch(() => undefined);
      throw new Error(`${kept.name} keeps its gate, and goes on as it was: ${reason(error)}`, { cause: error });
    });
  await forgetGate(client, kept.name);
  await seat.clear();
  const { needs, shape } = taken.point;
  await seat.start(taken.copies, (full) => place(client, { needs, memory: shape.memory, rather: machine.on, full }));
  const there = await seat.taken();
  if (!there) throw new Error(`${kept.name} did not get its address back: start over`);
  await takeOff(client, kept.name, there);
}

/** It is at its own address again, and its kernel has to know that. */
async function takeOff(client: Client, name: string, machine: OciMachine): Promise<void> {
  await inside(client, machine, ["mask", "--off"]).catch((error: unknown) => {
    throw new Error(`${name} has its address back, and still takes it for another one: ${reason(error)}. Take the gate away once more`, { cause: error });
  });
}

/**
 * For when no point brings the machine back, or when the gate is lost together with it. Restores the newest point as
 * it is, as an ordinary restore does: open connections break, and what happened since that point is lost. The new
 * gate has the address of the old one.
 */
export async function startOver(client: Client, name: string, gate: GateOptions, options: KeeperOptions = {}): Promise<Keeper> {
  // A gate was about to step in front of it, and never did. It has lost nothing.
  if (await setRight(client, name)) return Keeper.protect(client, name, gate, options);
  const old = await Gate.find(client, name);
  const point = await newest(client, name);
  if (!point) throw new Error(`${name} has no point`);
  const kept = fromLabels(point.labels) ?? (await old?.kept());
  if (!kept) throw new Error(`${name} has no gate, and its point does not say how the machine was made`);
  const isUp = old !== undefined && (await answers(old));
  const mayGo = async () => {
    if (await runs(client, name)) throw new Error(`${name} runs, and only its gate is gone: ${old && !(await old.gone()) ? "take that away, and " : ""}keep it again, and it gets a new one at the same address`);
  };
  if (!isUp) await mayGo();
  // They may still try to bring back what is given up here.
  await dismiss(client, name);
  if (isUp) {
    await atWorkStill(old);
    await (await Keeper.resume(client, name, options)).replace(point);
  } else {
    await mayGo();
    const seat = new Seat(client, kept);
    const copies = await seat.copies(point);
    const rather = await seat.clear();
    await forgetGate(client, name);
    await seat.start(copies, (full) => place(client, { needs: point.needs, memory: point.shape.memory, rather, full }));
  }
  try {
    // Its first point takes the place of the old ones.
    return await Keeper.protect(client, name, { ...(kept.gate ? { address: kept.gate } : {}), ...gate }, options);
  } catch (error) {
    throw new Error(`${name} runs again, but without a gate: ${reason(error)}. Keep it once more, and the gate gets its old address`, { cause: error });
  }
}

/** Which keeper is at work even after those in the cluster are gone. The gate goes on counting on one for some seconds. */
async function atWorkStill(gate: Gate): Promise<string | undefined> {
  for (const end = Date.now() + NOTICED_MS; ; await new Promise((r) => setTimeout(r, 100))) {
    const keeper = (await gate.up(GATE_ANSWERS_MS).catch(() => undefined))?.keeper ?? undefined;
    if (!keeper || Date.now() > end) return keeper;
  }
}

/** The newest point there is of this machine. */
async function newest(client: Client, name: string): Promise<OciPoint | undefined> {
  const points = await client.point.list({ labels: { [FOR]: name } });
  return points.filter((p): p is OciPoint => p.kind === "oci" && p.ready).sort((a, b) => takenAt(b.name ?? "") - takenAt(a.name ?? ""))[0];
}

/** Whether the gate can still be asked. On a worker that is gone, a question may stay without any answer. */
function answers(gate: Gate): Promise<boolean> {
  const silent = new Promise<boolean>((resolve) => setTimeout(resolve, 2 * GATE_ANSWERS_MS, false).unref());
  return Promise.race([gate.up(GATE_ANSWERS_MS).then(() => true, () => false), silent]);
}

async function theOne(client: Client, where: { name: string }, otherwise: string): Promise<OciMachine> {
  const [machine, ...more] = await client.machine.list(where);
  if (!machine) throw new Error(otherwise);
  if (more.length > 0) throw new Error(`${more.length + 1} machines are called ${where.name}`);
  if (machine.kind !== "oci") throw new Error(`${where.name} brings its own system: only machines made from container images are kept`);
  return machine;
}

function stopwatch(): { laps: Record<string, number>; lap(name: string): void } {
  const began = performance.now();
  const laps: Record<string, number> = {};
  return { laps, lap: (name) => void (laps[name] = Math.round(performance.now() - began)) };
}
