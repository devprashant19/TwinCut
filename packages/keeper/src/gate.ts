import { randomBytes } from "node:crypto";
import { failed, type Arrival, type Client, type Egress, type Machine, type NetState, type NetworkId, type NodeName, type OciImage, type OciMachine, type OciPoint, type OciResume } from "virtax";

/** Labels tie everything to the machine it is for, so that the cluster itself holds all there is to know. */
export const FOR = "twincut";
export const GATE_FOR = "twincut-gate";
/** On a disk of an image that no machine has ever run from. */
export const SPARE_FOR = "twincut-gate-spare";
export const SECOND_FOR = "twincut-second";
export const SCENE_FOR = "twincut-scene";
/** On a point: the address of the machine that it is of. */
export const AT = "twincut-at";
/** On a point: a copy from it cannot say a word before its kernel was told who it is. */
export const BARE = "twincut-bare";
/** On the same one: the machine that it was taken of. While that one runs, nothing that was made from the point counts. */
export const WAS = "twincut-was";
/** On a machine: the address that its connections have, if that is not its own. */
export const FACE = "twincut-face";

/** On a gate whose log another machine has as well, and on the point that the next gate is made from. */
const MIRRORED = "twincut-mirrored";
export const SEED_FOR = "twincut-seed";

export const HOME = "/twincut";

/**
 * In the gate's machine and the mirror's: what proves to each that the other one is what it says. It is in the point that
 * the next gate is made from as well, and nowhere else. Whoever can read files there through the cluster has it too.
 */
export const KEY = `${HOME}/key`;
export const IMAGE = "docker.io/library/alpine:3.20";

export type GateState = "live" | "suspect" | "lost" | "probing" | "replaying" | "refused";

export interface Asked {
  readonly number: number;
  readonly what: string;
}

export interface GateStatus {
  readonly state: GateState;
  readonly why: string | null;
  /** It is suspect, and that may pass by itself. Without a point it is all there is, so nobody takes its place. */
  readonly passes?: boolean;
  readonly connections: number;
  readonly clients: number;
  /** How many connections wait with something to say that a point has to hold first. */
  readonly held: number;
  /** For how many milliseconds the machine has worked since the newest point that is ready. A copy does that again. */
  readonly behind: number | null;
  /** `stuck` says why the log cannot be written, as when the disk is full. Everybody stays connected and waits for that. */
  readonly log: { readonly first: number; readonly cursor: number; readonly end: number; readonly bytes: number; readonly limit: number; readonly stuck?: string | null };
  readonly points: readonly { readonly name: string; readonly low: number; readonly ready: boolean }[];
  /** Points that somebody needs for now, however old they are. */
  readonly pinned: readonly string[];
  /** The gate's clock, in milliseconds. The log goes by it. */
  readonly now: number;
  /** Where the machine is that counts now. */
  readonly machine: string;
  /** A copy that does everything again beside the machine, from `point` on. `late` says by how many milliseconds. */
  readonly second: ({ readonly at: string; readonly point: string } & ({ readonly state: "asked" } | { readonly state: "following"; readonly behind: number; readonly late: number; readonly compared: number })) | null;
  /** Why the last one was given up. */
  readonly second_why: string | null;
  /** The keeper that is at work. No other one brings the machine back meanwhile. */
  readonly keeper: string | null;
  /** The request that was taken out at the last loss, because the machine died of it twice. */
  readonly cut?: string | null;
  /**
   * How the machine stands that has the log as well: it has all of it, or not yet, or it cannot be reached, and then
   * clients wait. Or there is none for now. Null for a gate that was made without one.
   */
  readonly mirror?: "whole" | "behind" | "away" | "alone" | "fenced" | null;
  /** What somebody wants of the keeper at work, and how the last such thing ended: `why` says why it was not done. */
  readonly asked?: Asked | null;
  readonly did?: { readonly number: number; readonly why: string | null } | null;
  /** How many clients and services of the last gate this one still looks for. */
  readonly sought?: number;
  readonly recovery: {
    readonly fed_again: number;
    readonly compared: number;
    readonly excused: number;
    readonly probe_ms: number;
    readonly replay_ms: number;
    readonly down_ms: number;
    /** How long a segment takes to the copy that is catching up, and back. Null at any other time. */
    readonly round_trip_us?: number | null;
  };
}

/** What it takes to make the machine again. It is written down before the machine is ever lost. */
export interface Kept {
  readonly name: string;
  readonly labels: Readonly<Record<string, string>>;
  readonly network: NetworkId;
  readonly nic: string;
  readonly ip: string;
  /** The address that its connections have, if a second machine took over: it goes on as the first one. */
  readonly face?: string;
  readonly egress: Egress;
  readonly names: readonly string[];
  readonly mounts: Readonly<Record<string, string>>;
  /** The gate's own address, once it has one. Clients know that one only. */
  readonly gate?: string;
  /** The names that the gate has, if it has the address that was the machine's. */
  readonly known?: readonly string[];
}

/** Whether the machine has its connections under another address than the network knows it by. */
export function isMasked({ face, ip }: Kept): boolean {
  return face !== undefined && face !== ip;
}

/** Whether the gate has the address that was the machine's own: it stepped in front of one that was in use. */
export function isInPlace({ face, gate }: Kept): boolean {
  return face !== undefined && face === gate;
}

/** In a machine, and in every point of it since: the connections that it had before there was a gate. */
export const MET = `${HOME}/met`;

/** What a program in such a machine has to be told besides. */
export const metBy = (kept: Kept): readonly string[] => (isInPlace(kept) ? ["--met", MET] : []);

/** The time is in a point's name, so that it needs no other place. It is always after that of the one before. */
export const pointName = (name: string, count: number, after = 0): string => `${name}-${Math.max(Date.now(), after + 1).toString(36)}-${count}`;
export const takenAt = (point: string): number => parseInt(point.split("-").at(-2) ?? "0", 36);

/** What a label holds, and how many of them this may take. */
const LABEL = 255;
const LABELS = 40;

/**
 * The same as labels, for each point: when the gate is lost together with the machine, the points are all that
 * is left. Without them if there is too much to say. Then it takes the gate to start over.
 */
export function toLabels(kept: Kept): Record<string, string> {
  const pieces = Buffer.from(JSON.stringify(kept)).toString("base64url").match(new RegExp(`.{1,${LABEL}}`, "g")) ?? [];
  return pieces.length > LABELS ? {} : Object.fromEntries(pieces.map((piece, i) => [`${FOR}-kept-${i}`, piece]));
}

export function fromLabels(labels: Readonly<Record<string, string>> = {}): Kept | undefined {
  let text = "";
  for (let i = 0; labels[`${FOR}-kept-${i}`]; i++) text += labels[`${FOR}-kept-${i}`]!;
  return text ? (JSON.parse(Buffer.from(text, "base64url").toString()) as Kept) : undefined;
}

/** The port on which the machine finds the gate, and where the service behind it really is. */
export interface Service {
  readonly port: number;
  readonly to: string;
}

export interface Cover {
  readonly port: number;
  /** Only the first few answers of each connection. All of them if it does not say. */
  readonly opening?: number;
}

export type Turns = "strict" | "queued" | "free";

export interface GateOptions {
  /** The gate's program, built for Linux without any shared library. */
  readonly program: Uint8Array;
  /** Ports of the machine that clients use. The gate listens on the same ones. */
  readonly ports: readonly number[];
  readonly services?: readonly Service[];
  /**
   * `strict`, unless it says otherwise: one client request at a time. `queued`: as many as there are, in an order that
   * software with one thread takes them in again, on a machine with one processor. `free`: all at once, and a copy may
   * take them in another order and be refused.
   */
  readonly turns?: Turns;
  readonly patience?: number;
  /**
   * Ports, of the machine or of a service, whose answers no copy could give again, such as those with random numbers or
   * the time in them. Each waits until a point holds it. Or only the first few on each connection, as for a handshake.
   */
  readonly cover?: readonly Cover[];
  /** Wait for the disk before anything is passed on, so that the log outlives the gate's own machine. */
  readonly sync?: boolean;
  /**
   * Have a machine on another worker keep the log as well, so that connections outlive the loss of the gate's worker.
   * Nothing is passed on before that machine has it.
   */
  readonly mirror?: boolean;
  /** Output that may differ in a replay, as `twincut-gate --excuse` takes it, such as `http-date`. */
  readonly excuse?: readonly string[];
  /** The gate's own address, to have the one that clients know from an earlier gate. */
  readonly address?: string;
  /**
   * Step in front of the machine while it is in use. The gate gets the machine's own address, and all connections to it
   * stay open. Those that the machine itself has made to others begin anew.
   */
  readonly inPlace?: boolean;
  readonly image?: string;
  readonly cpus?: number;
  readonly memory?: number;
}

/** What is fixed once a gate is made. */
export type Made = Omit<GateOptions, "program" | "image" | "cpus">;

export function netOf(machine: OciMachine): NetState {
  const nets = machine.devices.filter((d): d is NetState => d.kind === "net");
  const [net, ...more] = nets;
  if (!net || more.length > 0) throw new Error(`${machine.name ?? machine.id} has ${nets.length} networks: one is needed`);
  return net;
}

/** The cluster may take a moment to let the address of a machine go that was just removed. */
const ADDRESS_MS = 5_000;

/** `enough` says that somebody else has made what was to be made. */
export async function onceFree<T>(make: () => Promise<T>, enough: () => Promise<boolean> = async () => false): Promise<T> {
  for (const began = Date.now(); ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      return await make();
    } catch (error) {
      if (!failed(error) || error.failure.code !== "address-taken" || Date.now() - began > ADDRESS_MS || (await enough())) throw error;
    }
  }
}

/**
 * A disk for a machine of TwinCut's own. In Virtax one worker makes all disks from images, the first by name, and while
 * that one is dead nobody does. So the first time leaves a disk that no machine ever runs from, and each machine gets a
 * copy, which any worker can make.
 */
export async function diskFor(client: Client, kept: string, image: string, as: { readonly name: string; readonly labels: Readonly<Record<string, string>> }): Promise<OciImage> {
  const labels = { [SPARE_FOR]: kept, "twincut-image": image };
  const spares = await client.disk.list({ labels });
  const spare = spares.find((d) => d.ready)?.id ?? (await client.image.oci(image, { name: `${kept}-spare`, labels })).disk;
  return client.image.oci(await client.disk.copy(spare, as, { wait: true }));
}

/** Makes a machine on the worker that is named, if one is, and waits for it until `signal` ends that. */
export type Create = (where: { on?: NodeName }, signal: AbortSignal) => Promise<Arrival>;

/** In bytes, unless it is said otherwise. */
export const GATE_MEMORY = 512 << 20;

export async function workerIsDead(client: Client, machine: Machine): Promise<boolean> {
  return (await client.node.list({ kind: "worker" })).some((w) => w.name === machine.on && w.health === "dead");
}

/** One that was just made is stopped as well, but it is wanted. */
export function hasEnded(machine: Machine): boolean {
  return machine.phase === "stopped" && machine.wanted === "stopped";
}

/** The gate's machine is lost, and another machine may have what it knew. */
export class GateLost extends Error {}

/** No answer came from the gate. It may have done what it was told, or not. */
export class NoAnswer extends Error {}

/** The gate can do nothing now, because its log cannot be written. It can once there is room on its disk again. */
export class GateStuck extends Error {}

const STUCK = "the log cannot be written: ";

/** How often to look whether a gate that does not answer is lost. */
const LOST_MS = 1_000;

/** There if no point brought the machine back, and why. */
const GIVEN_UP = `${HOME}/given-up`;

/** It starts the gate again whenever it ends, and then from the log. */
const RUNS = { command: ["sh", "-c"], args: [`while :; do [ -e ${HOME}/run ] && sh ${HOME}/run >>${HOME}/out 2>&1; sleep 0.1; done`] };

/** What the next gate is made from. */
export interface Next {
  readonly kept: Kept;
  readonly labels: Record<string, string>;
  readonly from: OciResume;
  readonly needs: OciPoint["needs"];
  readonly memory: number;
}

/** The gate's own machine, which stands in front of the one that is protected. */
export class Gate {
  private program: Uint8Array | undefined;

  private constructor(
    private readonly client: Client,
    readonly machine: OciMachine,
    readonly address: string,
  ) {}

  static of(client: Client, machine: OciMachine): Gate {
    return new Gate(client, machine, netOf(machine).ip);
  }

  static async find(client: Client, name: string): Promise<Gate | undefined> {
    const [machine] = await client.machine.list({ labels: { [GATE_FOR]: name } });
    return machine?.kind === "oci" ? Gate.of(client, machine) : undefined;
  }

  get mirrored(): boolean {
    return MIRRORED in (this.machine.labels ?? {});
  }

  /**
   * Whether its worker is gone for good, and its log with it. When another machine has the log, it is not started again
   * either after it ended: its new kernel would tell the clients that it knows none of them.
   */
  async gone(): Promise<boolean> {
    if (await workerIsDead(this.client, this.machine)) return true;
    if (!this.mirrored) return false;
    const machine = await this.client.machine.get(this.machine).catch((error: unknown) => {
      if (failed(error, "missing")) return undefined;
      throw error;
    });
    return !machine || hasEnded(machine);
  }

  /** Whether it was set up to the end. Whoever began that may have died on the way. */
  complete(): Promise<boolean> {
    return this.client.machine.fs.exists(this.machine, `${HOME}/run`).catch(() => true);
  }

  /** Whether it cannot start, since the mirror that it was told of does not have all of the log. */
  hasNoLog(): Promise<boolean> {
    return this.client.machine.fs.readText(this.machine, `${HOME}/out`).then((said) => said.includes("has no complete log"), () => false);
  }

  static async create(client: Client, kept: Kept, options: GateOptions, memory: number, on?: NodeName): Promise<Gate> {
    const names = kept.known ? { names: kept.known } : {};
    const machine = await Gate.room(client, kept, options, memory, on, options.address ? { ip: options.address, ...names } : {});
    const gate = Gate.of(client, machine);
    await gate.install(kept, options, memory);
    if (options.mirror) await gate.keepSeed({ ...kept, gate: gate.address });
    await gate.begin(options.mirror ? "none" : undefined);
    await gate.up();
    return gate;
  }

  /**
   * Makes all that a gate at the machine's own address needs while the machine still has that one: a point of another
   * machine, `room`, where such a gate is about to run. Nobody needs that one any more then, and its address is for the
   * copy that goes behind the gate.
   */
  static async ahead(client: Client, machine: OciMachine, kept: Kept, options: GateOptions, memory: number, on?: NodeName): Promise<{ readonly kept: Kept; readonly next: Next; readonly room: OciMachine }> {
    const room = await Gate.room(client, kept, options, memory, on, {});
    const behind: Kept = { ...kept, ip: netOf(room).ip, face: kept.ip, gate: kept.ip, names: [], known: kept.names };
    const gate = new Gate(client, room, kept.ip);
    gate.program = options.program;
    await gate.install(behind, options, memory, true);
    const next = await Gate.next(client, await gate.keepSeed(behind));
    await gate.lend(machine);
    return { kept: behind, next, room };
  }

  /** A machine for a gate. */
  private static async room(client: Client, kept: Kept, options: GateOptions, memory: number, on: NodeName | undefined, net: { ip?: string; names?: readonly string[] }): Promise<OciMachine> {
    const labels = { [GATE_FOR]: kept.name, ...(options.mirror ? { [MIRRORED]: "yes" } : {}) };
    const image = await diskFor(client, kept.name, options.image ?? IMAGE, { name: `${kept.name}-gate`, labels });
    const machine = {
      name: `${kept.name}-gate`,
      labels,
      ...(on ? { on } : {}),
      from: image,
      cpus: options.cpus ?? 1,
      memory,
      ...RUNS,
      devices: [client.machine.device.net({ name: "eth0", network: kept.network, ...net })],
    };
    const made = await onceFree(() => client.machine.create(machine, { wait: true }));
    if (!("arrived" in made) || made.arrived.kind !== "oci") throw new Error("the gate's machine did not start");
    return made.arrived;
  }

  /** Puts all there that the gate needs. It does not start yet. `stepsIn` says that it takes up connections that are older than itself. */
  private async install(kept: Kept, options: GateOptions, memory: number, stepsIn = false): Promise<void> {
    const fs = this.client.machine.fs;
    const far = [
      ...options.ports.flatMap((port) => ["--listen", `${this.address}:${port}`]),
      ...(options.services ?? []).flatMap((s) => ["--service", `${this.address}:${s.port}=${s.to}`]),
    ];
    const words = [
      ...["--machine", kept.ip],
      ...far,
      ...["--turns", options.turns ?? "strict"],
      ...["--patience", String(options.patience ?? 1000)],
      ...(options.cover ?? []).flatMap((c) => (c.opening ? ["--cover-opening", `${c.port}=${c.opening}`] : ["--cover", String(c.port)])),
    ];
    if (words.some((word) => !/^[\w./:=-]+$/.test(word))) throw new Error("a port, address or number is not one");
    for (const what of options.excuse ?? []) {
      if (what.includes("'")) throw new Error(`${what}: write the quote as \\x27`);
      words.push("--excuse", what);
    }
    // These are for the gate itself. A copy that lives the past again needs the others only. What is left of the memory
    // is for what is on its way, and for the kernel.
    const own = ["--log", `${HOME}/log`, "--hold", String(Math.max(1, memory >> 22)), ...(options.sync ? ["--sync"] : [])];
    const run = [`${HOME}/gate`, "run", ...words, ...own].map((word) => (/^[\w./:=-]+$/.test(word) ? word : `'${word}'`)).join(" ");
    await fs.mkdir(this.machine, HOME);
    await this.keep(kept);
    await fs.write(this.machine, `${HOME}/words.json`, JSON.stringify(words));
    await fs.write(this.machine, `${HOME}/gate`, options.program, { mode: 0o755 });
    if (options.mirror) await fs.write(this.machine, KEY, randomBytes(32), { mode: 0o600 });
    const lines = [
      // One that begins with a mirror goes on with the log that is there.
      ...(options.mirror ? [`mirror=$(cat ${HOME}/mirror)`, `[ -e ${HOME}/log ] || [ $mirror != none ] && again=--resume`] : [`[ -e ${HOME}/log ] && again=--resume`]),
      ...(stepsIn ? [`[ "$again" ] || again="--met ${MET}"`] : []),
      `exec ${run}${options.mirror ? ` --key ${KEY} --mirror $mirror` : ""} $again`,
    ];
    await fs.write(this.machine, `${HOME}/run.new`, `${lines.join("\n")}\n`);
    if (!options.mirror && !stepsIn) return;
    // Who is connected to one that steps in is known to it only once it asks, and until then a copy must hear nothing either.
    await this.silence([...far, ...(stepsIn ? ["--machine", kept.ip] : [])]);
  }

  private async silence(far: readonly string[]): Promise<void> {
    // A machine that is made from the disk alone has to find all of it there.
    await this.client.machine.exec(this.machine, ["sync"], { timeout: 10 });
    const shut = await this.client.machine.exec(this.machine, [`${HOME}/gate`, "shut", ...far], { timeout: 10 });
    if (shut.code !== 0) throw new Error(`the gate's kernel cannot be silenced: ${Buffer.from(shut.errors).toString().trim()}`);
  }

  /**
   * Takes a point of the machine before a gate runs on it. A copy has the same address, and its kernel says nothing to
   * anyone until a gate is there that knows who is connected.
   */
  private async keepSeed(kept: Kept): Promise<OciPoint> {
    const labels = { ...toLabels(kept), [SEED_FOR]: kept.name, ...(this.mirrored ? { [MIRRORED]: "yes" } : {}) };
    if (!fromLabels(labels)) throw new Error(`there is too much to say of ${kept.name} for labels, which the next gate is made from`);
    return this.captureSeed(`${kept.name}-seed`, labels);
  }

  private async captureSeed(name: string, labels: Readonly<Record<string, string>>): Promise<OciPoint> {
    const seed = await this.client.machine.capture(this.machine, { name, labels });
    await this.client.waitForReady(seed);
    return seed;
  }

  /**
   * The same point again for workers whose processors lack something that the machine of the first one has seen. Nothing in
   * the gate's memory is needed but that its kernel is silent. So a new machine, with an address of its own, starts from
   * the disk on such a worker, is silenced there, and a point of that one takes the place of the first.
   */
  static async refit(client: Client, seed: OciPoint, on: NodeName): Promise<OciPoint> {
    const kept = fromLabels(seed.labels);
    const { boot } = seed.disks;
    if (!kept?.gate || !boot) throw new Error(`${seed.name ?? seed.id} does not say how the gate was made`);
    const as = { name: `${kept.name}-seed`, labels: { [SEED_FOR]: kept.name } };
    const from = await client.image.oci(await client.disk.copy(boot, as, { wait: true }));
    const { cpus, memory } = seed.shape;
    const devices = [client.machine.device.net({ name: "eth0", network: kept.network })];
    const made = await client.machine.create({ ...as, on, from, cpus, memory, ...RUNS, devices }, { wait: true });
    if (!("arrived" in made) || made.arrived.kind !== "oci") throw new Error("the machine for the next gate's point did not start");
    const room = new Gate(client, made.arrived, kept.gate);
    const words = await room.words();
    const far = words.flatMap((word, i) => (word === "--listen" || word === "--service" ? [word, words[i + 1]!] : []));
    await room.silence([...far, ...(isInPlace(kept) ? ["--machine", kept.ip] : [])]);
    const again = await room.captureSeed(`${kept.name}-seed-${Date.now().toString(36)}`, seed.labels ?? {});
    await client.point.remove(seed).catch(() => undefined);
    return again;
  }

  /** All that can be done for the next gate before its address is free. */
  static async next(client: Client, seed: OciPoint): Promise<Next> {
    const kept = fromLabels(seed.labels);
    const { boot } = seed.disks;
    if (!kept?.gate || !boot) throw new Error(`${seed.name ?? seed.id} does not say how the gate was made`);
    const labels = { [GATE_FOR]: kept.name, ...(MIRRORED in (seed.labels ?? {}) ? { [MIRRORED]: "yes" } : {}) };
    const disk = await client.disk.copy(boot, { name: `${kept.name}-gate`, labels }, { wait: true });
    return { kept, labels, from: await client.image.point(seed, { disk }), needs: seed.needs, memory: seed.shape.memory };
  }

  /** Has `make` make the next gate, unless `enough` says that there is one. It does not start yet. */
  static async again(client: Client, { kept, labels, from }: Next, make: (labels: Record<string, string>, create: Create) => Promise<OciMachine>, enough?: () => Promise<boolean>): Promise<Gate> {
    const names = kept.known ? { names: kept.known } : {};
    const devices = [client.machine.device.net({ name: "eth0", network: kept.network, ip: kept.gate!, ...names })];
    const machine = await make(labels, (where, signal) => onceFree(() => client.machine.create({ name: `${kept.name}-gate`, labels, from, devices, ...where }, { wait: true, signal }), enough));
    return new Gate(client, machine, kept.gate!);
  }

  /** Has the gate start. If there is a mirror, it is told which one has the log that it goes on with. */
  async begin(mirror?: string): Promise<void> {
    const fs = this.client.machine.fs;
    if (mirror) await fs.write(this.machine, `${HOME}/mirror`, mirror);
    await fs.rename(this.machine, `${HOME}/run.new`, `${HOME}/run`);
  }

  async keep(kept: Kept): Promise<void> {
    const { fs } = this.client.machine;
    await fs.write(this.machine, `${HOME}/kept.new`, JSON.stringify({ ...kept, gate: this.address }));
    await fs.rename(this.machine, `${HOME}/kept.new`, `${HOME}/kept.json`);
  }

  /** Tells one that steps in who is connected to the machine, and which point of it has all of them. */
  async meet(point: string, met: readonly string[]): Promise<void> {
    await this.client.machine.fs.write(this.machine, MET, `${[point, ...met].join("\n")}\n`);
  }

  /** Puts the gate's program into another machine, and says where it is there. */
  async lend(machine: OciMachine): Promise<string> {
    const { fs } = this.client.machine;
    const as = { user: "root" };
    const program = `${HOME}/gate`;
    this.program ??= await fs.read(this.machine, program);
    await fs.mkdir(machine, HOME, as);
    await fs.write(machine, `${program}.new`, this.program, { mode: 0o755, ...as });
    await fs.rename(machine, `${program}.new`, program, as);
    return program;
  }

  async kept(): Promise<Kept> {
    return JSON.parse(await this.client.machine.fs.readText(this.machine, `${HOME}/kept.json`)) as Kept;
  }

  /** How the gate was started, but for what concerns only itself. */
  async words(): Promise<readonly string[]> {
    return JSON.parse(await this.client.machine.fs.readText(this.machine, `${HOME}/words.json`)) as string[];
  }

  /** What it was made with. All of it is written down where it runs, or can be seen on its machine. */
  async made(): Promise<Made> {
    const [words, run, kept] = await Promise.all([this.words(), this.client.machine.fs.readText(this.machine, `${HOME}/run`), this.kept()]);
    const pairs = words.flatMap((word, i) => (i % 2 === 0 ? [[word, words[i + 1]!] as const] : []));
    const said = (flag: string) => pairs.flatMap(([word, value]) => (word === flag ? [value] : []));
    const port = (address: string) => Number(address.split(":")[1]);
    return {
      ports: said("--listen").map(port),
      services: said("--service").map((s) => s.split("=")).map(([at, to]) => ({ port: port(at!), to: to! })),
      turns: said("--turns")[0] as Turns,
      patience: Number(said("--patience")[0]),
      excuse: said("--excuse"),
      cover: [...said("--cover").map((p) => ({ port: Number(p) })), ...said("--cover-opening").map((c) => c.split("=").map(Number)).map(([p, opening]) => ({ port: p!, opening: opening! }))],
      // This one is the gate's own, and not among its other words.
      sync: / --hold \d+ --sync /.test(run),
      mirror: this.mirrored,
      memory: this.machine.shape.memory,
      address: this.address,
      inPlace: isInPlace(kept),
    };
  }

  /** Writes down that no point brings the machine back, so that no keeper tries them all again before somebody says so. */
  async giveUp(why: string): Promise<void> {
    await this.client.machine.fs.write(this.machine, GIVEN_UP, why);
  }

  /** Why the machine was given up, if it was. */
  givenUp(): Promise<string | undefined> {
    return this.client.machine.fs.readText(this.machine, GIVEN_UP).catch(unlessMissing);
  }

  async tryAgain(): Promise<void> {
    await this.client.machine.fs.remove(this.machine, GIVEN_UP).catch(unlessMissing);
  }

  /** Waits until the gate takes commands, and starts its machine if that had stopped. */
  async up(patience = 30_000): Promise<GateStatus> {
    const end = Date.now() + patience;
    for (;;) {
      let silent: unknown;
      try {
        return await this.status();
      } catch (error) {
        if (error instanceof GateLost) throw error;
        if (this.mirrored && (await this.gone().catch(() => false))) throw new GateLost(`the gate's machine is lost: ${reason(error)}`);
        silent = error;
      }
      // When the cluster does not answer either, nobody can tell.
      const machine = await this.client.machine.get(this.machine).catch((error: unknown) => {
        throw failed(error, "missing") ? new Error("the gate's machine is gone, and its log with it", { cause: error }) : error;
      });
      if (machine.phase === "stopped") await this.client.machine.start(machine).catch(() => undefined);
      if (Date.now() > end) {
        // As long as its worker may come back, so may the gate.
        if (isUnheard(silent) && !(await workerIsDead(this.client, machine))) throw silent;
        throw new Error(`the gate takes no commands: ${reason(silent)}`, { cause: silent });
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** A worker that is gone does not even say that, and a machine that has just ended only refuses. */
  private async unlessLost<T>(answer: Promise<T>): Promise<T> {
    if (!this.mirrored) return answer;
    const sure = answer.catch(async (error: unknown) => {
      throw (await this.gone().catch(() => false)) ? new GateLost(`the gate's machine is lost: ${reason(error)}`) : error;
    });
    let timer: NodeJS.Timeout | undefined;
    const lost = new Promise<never>((_, reject) => {
      timer = setInterval(() => void this.gone().then((gone) => gone && reject(new GateLost("the gate's worker is gone")), () => undefined), LOST_MS);
    });
    return Promise.race([sure, lost]).finally(() => clearInterval(timer));
  }

  command(...words: string[]): Promise<GateStatus> {
    return this.ask(["ctl", ...words], 10);
  }

  /** Runs the gate's program beside the gate, and takes what it says. */
  async ask<T extends object>(words: readonly string[], timeout: number): Promise<T> {
    const asked = words.slice(0, 2).join(" ");
    const { code, output, errors } = await this.unlessLost(this.client.machine.exec(this.machine, [`${HOME}/gate`, ...words], { timeout })).catch((error: unknown) => {
      throw error instanceof GateLost ? error : new NoAnswer(`gate ${asked}: ${reason(error)}`, { cause: error });
    });
    const text = Buffer.from(output).toString();
    let answer: T | { error: string };
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      const said = `${text}${Buffer.from(errors).toString()}`.trim();
      if (words[0] === "ctl") throw new NoAnswer(`gate ${asked}: ${said || `no answer, and code ${code}`}`);
      throw new Error(`gate ${asked}: ${said}`);
    }
    if ("error" in answer) throw new (answer.error.startsWith(STUCK) ? GateStuck : Error)(`gate ${asked}: ${answer.error}`);
    return answer;
  }

  status(): Promise<GateStatus> {
    return this.command("status");
  }

  /** Waits until a replay is over, one way or the other. `look` throws when there is nothing left to wait for. */
  async settled(look: (status: GateStatus) => Promise<void>): Promise<GateStatus> {
    for (;;) {
      const status = await this.status();
      if (status.state !== "probing" && status.state !== "replaying") return status;
      await look(status);
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  /** The state each time it changes, until the gate goes away or `signal` ends it. */
  async *changes(signal: AbortSignal): AsyncIterable<GateStatus> {
    const watch = await this.client.machine.spawn(this.machine, [`${HOME}/gate`, "ctl", "watch"], { signal });
    let rest = "";
    for await (const bytes of watch.output) {
      const lines = (rest + Buffer.from(bytes).toString()).split("\n");
      rest = lines.pop() ?? "";
      for (const line of lines) yield JSON.parse(line) as GateStatus;
    }
  }
}

/** The command never got to the gate's machine, as far as anybody knows. That says nothing about the gate. */
const isUnheard = (error: unknown) => error instanceof NoAnswer && failed(error.cause);

function unlessMissing(error: unknown): undefined {
  if (!failed(error, "missing")) throw error;
}

/** So long a machine that has just come back may take no command, in milliseconds. The network may answer before that. */
const COMMANDS_MS = 5_000;

/**
 * Runs the gate's program in the machine, and says what it printed. `wait` says for how long it is worth to try again when it
 * answered with that. One that does not run at all is tried again in any case.
 */
export async function inside(client: Client, machine: OciMachine, words: readonly string[], wait: (why: string) => number = () => 0, program = `${HOME}/gate`): Promise<string> {
  for (const began = Date.now(); ; await new Promise((r) => setTimeout(r, 50))) {
    let why: string;
    let cause: unknown;
    let most = COMMANDS_MS;
    try {
      const { code, output, errors } = await client.machine.exec(machine, [program, ...words], { user: "root", timeout: 10 });
      if (code === 0) return Buffer.from(output).toString();
      why = Buffer.from(errors).toString().trim();
      if (why.startsWith("twincut-gate: ")) most = wait(why);
    } catch (error) {
      if (failed(error, "missing")) throw error;
      [why, cause] = [reason(error), error];
    }
    if (Date.now() - began > most) throw new Error(why, { cause });
  }
}

export const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));
