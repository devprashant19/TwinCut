import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { connect, type Client, type Health, type MachineId, type NetworkId, type NodeName, type OciMachine } from "virtax";
import { Keeper, unprotect, type GateOptions, type KeeperEvent, type KeeperOptions } from "@twincut/keeper";

/** What the live tests share: machines on one network, and ways to lose one. */
export const MIB = 1 << 20;
const LABEL = { "twincut-live": "yes" };

export class Cloud {
  private constructor(
    readonly client: Client,
    readonly network: NetworkId,
  ) {}

  static async open(name: string): Promise<Cloud> {
    const client = await connect();
    return new Cloud(client, (await client.network.create({ name, labels: LABEL })).id);
  }

  async machine(name: string, image: string, command: string[], options: { memory?: number; env?: Record<string, string>; cpus?: number; on?: NodeName } = {}): Promise<OciMachine> {
    const from = await this.client.image.oci(image, { name, labels: LABEL });
    const [first, ...rest] = command;
    const made = await this.client.machine.create(
      {
        name,
        labels: LABEL,
        from,
        memory: options.memory ?? 256 * MIB,
        cpus: options.cpus ?? 1,
        ...(options.env ? { env: options.env } : {}),
        ...(options.on ? { on: options.on } : {}),
        // Without this, the image's own command stays and these are its arguments.
        ...(first === "--" ? { args: rest } : { command: [first ?? "sleep"], args: rest }),
        devices: [this.client.machine.device.net({ name: "eth0", network: this.network })],
      },
      { wait: true },
    );
    if (!("arrived" in made) || made.arrived.kind !== "oci") throw new Error(`${name} did not start: ${JSON.stringify(made)}`);
    return made.arrived;
  }

  async put(machine: OciMachine, files: Record<string, string>): Promise<void> {
    for (const [to, from] of Object.entries(files)) await this.client.machine.fs.write(machine, to, fs.readFileSync(new URL(from, import.meta.url)));
  }

  async sh(machine: OciMachine, command: string, timeout?: number): Promise<{ code: number; out: string; err: string }> {
    const r = await this.client.machine.exec(machine, ["sh", "-c", command], timeout ? { timeout } : {});
    return { code: r.code, out: Buffer.from(r.output).toString(), err: Buffer.from(r.errors).toString() };
  }

  /**
   * The workers that are there, by name. The first has a part of its own: it alone makes disks from images, so as long
   * as it is dead, nothing new starts in the cluster.
   */
  async workers() {
    const workers = await this.client.node.list({ kind: "worker" });
    return workers.filter((w) => w.health !== "dead").sort((a, b) => (a.name < b.name ? -1 : 1));
  }

  async current(name: string): Promise<OciMachine> {
    const [machine] = await this.client.machine.list({ name });
    if (machine?.kind !== "oci") throw new Error(`${name} is not there`);
    return machine;
  }

  /** Loses the machine, in one of the ways a machine is lost. */
  async lose(name: string, how: Death): Promise<void> {
    const machine = await this.current(name);
    switch (how) {
      case "removed":
        await this.client.machine.stop(machine, { force: true, wait: true });
        await this.client.machine.remove(machine);
        return;
      case "kernel panic":
        return this.sysrq(machine.id, "c");
      case "reset":
        return this.sysrq(machine.id, "b");
      case "hypervisor killed":
        return this.killHypervisor(machine);
    }
  }

  /** Kills the process that runs the machine, on the worker. It works only when that is this host. */
  killHypervisor(machine: OciMachine): void {
    execFileSync("sudo", ["kill", "-9", String(this.hypervisor(machine))]);
  }

  /** The process that runs the machine, when its worker is this host. */
  hypervisor(machine: OciMachine): number {
    // The process carries no name, but a thread of it is named after the boot disk.
    const disk = machine.devices.find((d) => d.kind === "block" && d.boot);
    if (disk?.kind !== "block") throw new Error("no boot disk");
    const find = `grep -l "^link-${disk.disk.slice(0, 10)}$" /proc/[0-9]*/task/*/comm 2>/dev/null | cut -d/ -f3 | sort -u`;
    const pid = execFileSync("sudo", ["sh", "-c", find]).toString().trim();
    if (!/^\d+$/.test(pid)) throw new Error(`which process runs ${disk.disk}? "${pid}"`);
    return Number(pid);
  }

  private async sysrq(machine: MachineId, key: string): Promise<void> {
    // A machine that has just come back may not take a command yet. Then nothing would happen to it.
    for (const end = Date.now() + 10_000; ; await sleep(100)) {
      const ready = await this.client.machine.exec(machine, ["true"], { timeout: 2 }).then((r) => r.code === 0, () => false);
      if (ready) break;
      if (Date.now() > end) throw new Error(`${machine} takes no commands`);
    }
    // It is gone before it can say how that went.
    const said = await this.client.machine.exec(machine, ["sh", "-c", `echo ${key} >/proc/sysrq-trigger`], { timeout: 3 }).then((r) => `code ${r.code} ${Buffer.from(r.errors).toString()}`, String);
    console.log(`sysrq ${key}: ${said.trim()}`);
  }

  /** What there is in the cluster, to find out why something failed. */
  async state(): Promise<string> {
    const nodes = (await this.client.node.list()).map((n) => `${n.name} ${n.kind} ${n.health ?? ""}`);
    const machines = (await this.client.machine.list()).map((m) => `${m.name ?? m.id} ${m.id} on ${m.on ?? "none"}: ${m.phase}, wanted ${m.wanted}`);
    return [...nodes, ...machines].join("\n");
  }

  async close(): Promise<void> {
    for (const m of await this.client.machine.list({ labels: LABEL })) {
      if (m.phase !== "stopped") await this.client.machine.stop(m, { force: true, wait: true }).catch(() => undefined);
      await this.client.machine.remove(m, { disks: "all" }).catch(() => undefined);
    }
    await this.client.close();
  }
}

export type Death = "removed" | "kernel panic" | "reset" | "hypervisor killed";
export const DEATHS: readonly Death[] = ["kernel panic", "hypervisor killed", "removed", "reset"];

/** A keeper at work, and what it said. */
export class Watched {
  readonly events: KeeperEvent[] = [];
  private keeper!: Keeper;
  private running!: Promise<string>;
  private constructor(
    private readonly cloud: Cloud,
    readonly name: string,
    private readonly show: (event: KeeperEvent) => void = (event) => console.log(JSON.stringify(event)),
  ) {}

  static async keep(cloud: Cloud, name: string, gate: Omit<GateOptions, "program">, options: KeeperOptions, show?: (event: KeeperEvent) => void): Promise<Watched> {
    const watched = new Watched(cloud, name, show);
    const program = fs.readFileSync(new URL("../gate/target/release/twincut-gate", import.meta.url));
    watched.keeper = await Keeper.protect(cloud.client, name, { program, ...gate }, { ...options, tell: watched.tell });
    watched.running = watched.keeper.run();
    return watched;
  }

  get address(): string {
    return this.keeper.gate.address;
  }

  get gate(): Keeper["gate"] {
    return this.keeper.gate;
  }

  rewind(text: string): Promise<boolean> {
    return this.keeper.rewind(text);
  }

  /** Goes on where another keeper died. */
  static async takeOver(cloud: Cloud, name: string, options: KeeperOptions): Promise<Watched> {
    const watched = new Watched(cloud, name);
    watched.keeper = await Keeper.resume(cloud.client, name, { ...options, tell: watched.tell });
    watched.running = watched.keeper.run();
    return watched;
  }

  private readonly tell = (event: KeeperEvent): void => {
    this.events.push(event);
    this.show(event);
  };

  /** The next event of this kind that happens after `since`. */
  async next<W extends KeeperEvent["what"]>(what: W, since: number, patience = 60_000): Promise<Extract<KeeperEvent, { what: W }>> {
    for (const end = Date.now() + patience; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
      const event = this.events.find((e): e is Extract<KeeperEvent, { what: W }> => e.what === what && e.at >= since);
      if (event) return event;
      if (this.events.at(-1)?.what === "given-up") break;
    }
    const up = await this.cloud.current(this.name).then((m) => this.cloud.sh(m, "cat /proc/uptime", 3)).then((r) => r.out.trim(), String);
    console.log(await this.cloud.state().catch(String));
    throw new Error(`no "${what}" within ${patience} ms, the machine is up for ${up} s: ${JSON.stringify(await this.gate.status().catch(String))}`);
  }

  /** Ends the keeper and leaves everything as it is. */
  async leave(): Promise<void> {
    this.keeper.stop();
    await this.running;
  }

  async stop(): Promise<void> {
    await this.leave();
    const log = await this.cloud.sh(this.gate.machine, "tail -c 2000 /twincut/out");
    if (log.out.trim()) console.log(`the gate said: ${log.out}`);
    await unprotect(this.cloud.client, this.name, { evenIfLost: true });
  }
}

/** When the cluster called which worker dead, or alive again. */
export class Calls {
  private readonly heard: { worker: NodeName; health: Health; at: number }[] = [];
  private readonly over = new AbortController();

  constructor(private readonly client: Client) {
    void this.listen();
  }

  private async listen(): Promise<void> {
    while (!this.over.signal.aborted) {
      try {
        for await (const e of this.client.events.watch({ signal: this.over.signal })) {
          if (e.what !== "node-health") continue;
          console.log(JSON.stringify(e));
          this.heard.push({ worker: e.node, health: e.health, at: Date.now() });
        }
      } catch {
        // The way to the cluster is gone for a moment.
      }
      await sleep(200);
    }
  }

  first(worker: NodeName, health: Health, since: number): number | undefined {
    return this.heard.find((h) => h.worker === worker && h.health === health && h.at >= since)?.at;
  }

  async wait(worker: NodeName, health: Health, since: number, patience = 300_000): Promise<number> {
    for (const end = Date.now() + patience; Date.now() < end; await sleep(100)) {
      const at = this.first(worker, health, since);
      if (at) return at;
    }
    throw new Error(`nobody called ${worker} ${health} within ${patience} ms`);
  }

  stop(): void {
    this.over.abort();
  }
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Markdown for the page of a workflow's run, or for the terminal if there is none. */
export function show(page: string): void {
  console.log(page);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${page}\n`);
}
export const table = (head: string[], rows: (string | number)[][]): string =>
  [head, head.map((_, i) => (i && rows.every((r) => /^[\d*]/.test(String(r[i]))) ? "---:" : "---")), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

/** What proof/check.py says. */
export interface Verdict {
  readonly ok: boolean;
  readonly acknowledged_writes: number;
  readonly counted: number;
  readonly lost: number;
  readonly forgotten: number | null;
  readonly doubled: number;
  readonly connections: number;
  readonly broken: number;
  readonly breaks: number;
  readonly longest_wait_s: number;
}

export function verdictTable(v: Verdict): string {
  const source = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${process.env.GITHUB_REPOSITORY ?? "devprashant19/TwinCut"}/blob/${process.env.GITHUB_SHA ?? "main"}`;
  const rows = [
    ["Writes that were acknowledged", v.acknowledged_writes.toLocaleString("en-US")],
    ["of those, gone afterwards", `**${Math.max(v.lost, v.forgotten ?? 0)}**`],
    ["Numbers given to two clients", `**${v.doubled}**`],
    ["Connections broken", `**${v.breaks}**, of ${v.connections} clients`],
    ["Longest wait for an answer", `${v.longest_wait_s.toFixed(1)} s`],
  ];
  return `${table(["What the clients were told", ""], rows)}

**${v.ok ? "Passed" : "Failed"}.** This was judged by [\`proof/check.py\`](${source}/proof/check.py) from what the clients wrote down. It knows nothing of TwinCut, and asks whether one server, asked every question once, could have given these answers.`;
}

export function save(name: string, evidence: object): void {
  const dir = new URL("../evidence/live/", import.meta.url);
  fs.mkdirSync(dir, { recursive: true });
  const run = process.env.GITHUB_RUN_ID ? { run: `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}`, commit: process.env.GITHUB_SHA } : {};
  fs.writeFileSync(new URL(`${name}.json`, dir), JSON.stringify({ ...run, ...evidence }, null, 2) + "\n");
}
