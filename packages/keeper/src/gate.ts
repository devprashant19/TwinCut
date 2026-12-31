import { failed, type Client, type Egress, type NetState, type NetworkId, type NodeName, type OciMachine } from "virtax";

/** Labels tie everything to the machine it is for, so that the cluster itself holds all there is to know. */
export const FOR = "twincut";
export const GATE_FOR = "twincut-gate";
export const SECOND_FOR = "twincut-second";
export const SCENE_FOR = "twincut-scene";
/** On a point: the address of the machine that it is of. */
export const AT = "twincut-at";
/** On a machine: the address that its connections have, if that is not its own. */
export const FACE = "twincut-face";

export const HOME = "/twincut";
const IMAGE = "docker.io/library/alpine:3.20";

export type GateState = "live" | "suspect" | "lost" | "probing" | "replaying" | "refused";

export interface GateStatus {
  readonly state: GateState;
  readonly why: string | null;
  readonly connections: number;
  readonly clients: number;
  /** How many connections wait with something to say that a point has to hold first. */
  readonly held: number;
  /** For how many milliseconds the machine has worked since the newest point that is ready. A copy does that again. */
  readonly behind: number | null;
  readonly log: { readonly first: number; readonly cursor: number; readonly end: number; readonly bytes: number; readonly limit: number };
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
  readonly recovery: {
    readonly fed_again: number;
    readonly compared: number;
    readonly excused: number;
    readonly probe_ms: number;
    readonly replay_ms: number;
    readonly down_ms: number;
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
}

/** Whether the machine has its connections under another address than the network knows it by. */
export function isMasked({ face, ip }: Kept): boolean {
  return face !== undefined && face !== ip;
}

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
  /** Output that may differ in a replay, as `twincut-gate --excuse` takes it, such as `http-date`. */
  readonly excuse?: readonly string[];
  /** The gate's own address, to have the one that clients know from an earlier gate. */
  readonly address?: string;
  readonly image?: string;
  readonly cpus?: number;
  readonly memory?: number;
}

export function netOf(machine: OciMachine): NetState {
  const nets = machine.devices.filter((d): d is NetState => d.kind === "net");
  const [net, ...more] = nets;
  if (!net || more.length > 0) throw new Error(`${machine.name ?? machine.id} has ${nets.length} networks: one is needed`);
  return net;
}

/** The cluster may take a moment to let the address of a machine go that was just removed. */
const ADDRESS_MS = 5_000;

export async function onceFree<T>(make: () => Promise<T>): Promise<T> {
  for (const began = Date.now(); ; await new Promise((r) => setTimeout(r, 50))) {
    try {
      return await make();
    } catch (error) {
      if (!failed(error) || error.failure.code !== "address-taken" || Date.now() - began > ADDRESS_MS) throw error;
    }
  }
}

/** In bytes, unless it is said otherwise. */
export const GATE_MEMORY = 512 << 20;

/** The gate's own machine, which stands in front of the one that is protected. */
export class Gate {
  private program: Uint8Array | undefined;

  private constructor(
    private readonly client: Client,
    readonly machine: OciMachine,
    readonly address: string,
  ) {}

  static async find(client: Client, name: string): Promise<Gate | undefined> {
    const [machine] = await client.machine.list({ labels: { [GATE_FOR]: name } });
    return machine?.kind === "oci" ? new Gate(client, machine, netOf(machine).ip) : undefined;
  }

  /** Whether its worker is gone for good, and its log with it. */
  async gone(): Promise<boolean> {
    return (await this.client.node.list({ kind: "worker" })).some((w) => w.name === this.machine.on && w.health === "dead");
  }

  /** Whether it was set up to the end. Whoever began that may have died on the way. */
  complete(): Promise<boolean> {
    return this.client.machine.fs.exists(this.machine, `${HOME}/run`).catch(() => true);
  }

  static async create(client: Client, kept: Kept, options: GateOptions, memory: number, on?: NodeName): Promise<Gate> {
    const labels = { [GATE_FOR]: kept.name };
    const image = await client.image.oci(options.image ?? IMAGE, { name: `${kept.name}-gate`, labels });
    const machine = {
      name: `${kept.name}-gate`,
      labels,
      ...(on ? { on } : {}),
      from: image,
      cpus: options.cpus ?? 1,
      memory,
      // It starts the gate again whenever it ends, and then from the log.
      command: ["sh", "-c"],
      args: [`while :; do [ -e ${HOME}/run ] && sh ${HOME}/run >>${HOME}/out 2>&1; sleep 0.1; done`],
      devices: [client.machine.device.net({ name: "eth0", network: kept.network, ...(options.address ? { ip: options.address } : {}) })],
    };
    const made = await onceFree(() => client.machine.create(machine, { wait: true }));
    if (!("arrived" in made) || made.arrived.kind !== "oci") throw new Error("the gate's machine did not start");
    const gate = new Gate(client, made.arrived, netOf(made.arrived).ip);
    await gate.install(kept, options, memory);
    return gate;
  }

  private async install(kept: Kept, options: GateOptions, memory: number): Promise<void> {
    const fs = this.client.machine.fs;
    const words = [
      ...["--machine", kept.ip],
      ...options.ports.flatMap((port) => ["--listen", `${this.address}:${port}`]),
      ...(options.services ?? []).flatMap((s) => ["--service", `${this.address}:${s.port}=${s.to}`]),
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
    await fs.write(this.machine, `${HOME}/run.new`, `[ -e ${HOME}/log ] && again=--resume\nexec ${run} $again\n`);
    await fs.rename(this.machine, `${HOME}/run.new`, `${HOME}/run`);
    await this.up();
  }

  async keep(kept: Kept): Promise<void> {
    const { fs } = this.client.machine;
    await fs.write(this.machine, `${HOME}/kept.new`, JSON.stringify({ ...kept, gate: this.address }));
    await fs.rename(this.machine, `${HOME}/kept.new`, `${HOME}/kept.json`);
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

  /** Waits until the gate takes commands, and starts its machine if that had stopped. */
  async up(patience = 30_000): Promise<GateStatus> {
    const end = Date.now() + patience;
    for (;;) {
      try {
        return await this.status();
      } catch (error) {
        if (Date.now() > end) throw new Error(`the gate takes no commands: ${String(error)}`, { cause: error });
      }
      const machine = await this.client.machine.get(this.machine).catch(() => undefined);
      if (machine?.phase === "stopped") await this.client.machine.start(machine).catch(() => undefined);
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  command(...words: string[]): Promise<GateStatus> {
    return this.ask(["ctl", ...words], 10);
  }

  /** Runs the gate's program beside the gate, and takes what it says. */
  async ask<T extends object>(words: readonly string[], timeout: number): Promise<T> {
    const { output, errors } = await this.client.machine.exec(this.machine, [`${HOME}/gate`, ...words], { timeout });
    const text = Buffer.from(output).toString();
    const asked = words.slice(0, 2).join(" ");
    let answer: T | { error: string };
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      throw new Error(`gate ${asked}: ${text}${Buffer.from(errors).toString()}`.trim());
    }
    if ("error" in answer) throw new Error(`gate ${asked}: ${answer.error}`);
    return answer;
  }

  status(): Promise<GateStatus> {
    return this.command("status");
  }

  /** Waits until a replay is over, one way or the other. `look` throws when there is nothing left to wait for. */
  async settled(look: () => Promise<void>): Promise<GateStatus> {
    for (;;) {
      const status = await this.status();
      if (status.state !== "probing" && status.state !== "replaying") return status;
      await look();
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
