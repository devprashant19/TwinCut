import { failed, type Client, type Egress, type NetState, type NetworkId, type NodeName, type OciImage, type OciMachine } from "virtax";

/** Labels tie everything to the machine it is for, so that the cluster itself holds all there is to know. */
export const FOR = "twincut";
export const GATE_FOR = "twincut-gate";
/** On a disk with the gate's system that no machine has ever run from. */
export const SPARE_FOR = "twincut-gate-spare";

const HOME = "/twincut";
const IMAGE = "docker.io/library/alpine:3.20";

export type GateState = "live" | "suspect" | "lost" | "probing" | "replaying" | "refused";

export interface GateStatus {
  readonly state: GateState;
  readonly why: string | null;
  readonly connections: number;
  readonly clients: number;
  readonly log: { readonly first: number; readonly cursor: number; readonly end: number; readonly bytes: number; readonly limit: number };
  readonly points: readonly { readonly name: string; readonly low: number; readonly ready: boolean }[];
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
  readonly egress: Egress;
  readonly names: readonly string[];
  readonly mounts: Readonly<Record<string, string>>;
  /** The gate's own address, once it has one. Clients know that one only. */
  readonly gate?: string;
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

export interface GateOptions {
  /** The gate's program, built for Linux without any shared library. */
  readonly program: Uint8Array;
  /** Ports of the machine that clients use. The gate listens on the same ones. */
  readonly ports: readonly number[];
  readonly services?: readonly Service[];
  readonly turns?: "strict" | "free";
  readonly patience?: number;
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

/**
 * A disk for a gate. In Virtax one worker makes all disks from images, the first by name, and while that one is dead
 * nobody does. A gate may be lost together with it. So the first gate leaves a disk that was never used, and every gate
 * gets a copy, which any worker can make.
 */
async function diskFor(client: Client, name: string, image: string, labels: Record<string, string>): Promise<OciImage> {
  const spares = await client.disk.list({ labels: { [SPARE_FOR]: name, "twincut-image": image } });
  const spare = spares.find((d) => d.ready)?.id ?? (await client.image.oci(image, { name: `${name}-gate-spare`, labels: { [SPARE_FOR]: name, "twincut-image": image } })).disk;
  return client.image.oci(await client.disk.copy(spare, { name: `${name}-gate`, labels }, { wait: true }));
}

/** In bytes, unless it is said otherwise. */
export const GATE_MEMORY = 512 << 20;

/** The gate's own machine, which stands in front of the one that is protected. */
export class Gate {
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
    const image = await diskFor(client, kept.name, options.image ?? IMAGE, labels);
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
      `${HOME}/gate run`,
      `--machine ${kept.ip}`,
      ...options.ports.map((port) => `--listen ${this.address}:${port}`),
      ...(options.services ?? []).map((s) => `--service ${this.address}:${s.port}=${s.to}`),
      `--turns ${options.turns ?? "strict"}`,
      `--patience ${options.patience ?? 1000}`,
      `--log ${HOME}/log`,
      // The rest is for what is on its way, and for the kernel.
      `--hold ${Math.max(1, memory >> 22)}`,
      ...(options.sync ? ["--sync"] : []),
    ];
    if (words.some((word) => !/^[\w./:= -]+$/.test(word))) throw new Error("a port, address or number is not one");
    for (const what of options.excuse ?? []) {
      if (what.includes("'")) throw new Error(`${what}: write the quote as \\x27`);
      words.push(`--excuse '${what}'`);
    }
    await fs.mkdir(this.machine, HOME);
    await fs.write(this.machine, `${HOME}/kept.json`, JSON.stringify({ ...kept, gate: this.address }));
    await fs.write(this.machine, `${HOME}/gate`, options.program, { mode: 0o755 });
    await fs.write(this.machine, `${HOME}/run.new`, `[ -e ${HOME}/log ] && again=--resume\nexec ${words.join(" ")} $again\n`);
    await fs.rename(this.machine, `${HOME}/run.new`, `${HOME}/run`);
    await this.up();
  }

  async kept(): Promise<Kept> {
    return JSON.parse(await this.client.machine.fs.readText(this.machine, `${HOME}/kept.json`)) as Kept;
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

  async command(...words: string[]): Promise<GateStatus> {
    const { output, errors } = await this.client.machine.exec(this.machine, [`${HOME}/gate`, "ctl", ...words], { timeout: 10 });
    const text = Buffer.from(output).toString();
    let answer: GateStatus | { error: string };
    try {
      answer = JSON.parse(text) as typeof answer;
    } catch {
      throw new Error(`gate ${words.join(" ")}: ${text}${Buffer.from(errors).toString()}`.trim());
    }
    if ("error" in answer) throw new Error(`gate ${words.join(" ")}: ${answer.error}`);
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
