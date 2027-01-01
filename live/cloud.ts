import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { connect, failed, type Client, type Disk, type MachineId, type NetworkId, type NodeName, type OciMachine } from "virtax";
import { Keeper, unprotect, type GateOptions, type KeeperEvent, type KeeperOptions } from "@twincut/keeper";
import { History, learn, note } from "./evidence.js";

export { History, note, save, tooMuch } from "./evidence.js";

/** What the live tests share: machines on one network, and ways to lose one. */
export const MIB = 1 << 20;
const LABEL = { "twincut-live": "yes" };
/** The clients that write down what they are told, and what judges and packs that. */
export const PROOF = { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py", "/history.py": "../proof/history.py" };

/** What check.py says of a history. */
export interface Verdict {
  readonly ok: boolean;
  readonly acknowledged_writes: number;
  readonly lost: number;
  /** Nothing if nobody could be asked in the end. */
  readonly forgotten: number | null;
  readonly doubled: number;
  readonly connections: number;
  /** Clients that were cut off for good, or that still waited when the time was up. */
  readonly broken: number;
  readonly breaks: number;
  readonly longest_wait_s: number;
  readonly wrong: Readonly<Record<string, number>>;
}

/** While a point is taken of it, a machine is paused, and takes no command: nothing of one that it refused then was done. */
const isPaused = (error: unknown): boolean => failed(error) && "phase" in error.failure && error.failure.phase === "paused";

export class Cloud {
  private constructor(
    readonly client: Client,
    readonly network: NetworkId,
  ) {}

  static async open(name: string): Promise<Cloud> {
    const client = await connect();
    // A cluster knows its build and not which release that is. Whoever installed it says so.
    const { build } = await client.cluster.version();
    learn({ virtax: process.env.VIRTAX_VERSION ?? "of an unknown release", build });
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
        // With nothing given, the image starts as it would anywhere. After "--", its own command stays and these are the arguments.
        ...(first === undefined ? {} : first === "--" ? { args: rest } : { command: [first], args: rest }),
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
    for (const end = Date.now() + 30_000; ; await sleep(200)) {
      try {
        const r = await this.client.machine.exec(machine, ["sh", "-c", command], timeout ? { timeout } : {});
        return { code: r.code, out: Buffer.from(r.output).toString(), err: Buffer.from(r.errors).toString() };
      } catch (error) {
        if (!isPaused(error) || Date.now() > end) throw error;
        console.log(`paused, so it took no command: ${command.slice(0, 60)}`);
      }
    }
  }

  /** Judges what the clients wrote down, in their own machine, and brings all of it here. */
  async judge(people: OciMachine): Promise<{ verdict: Verdict; history: History }> {
    const checked = await this.sh(people, "python3 /check.py /history.jsonl");
    console.log(checked.out, checked.err);
    if (!checked.out) throw new Error(`the checker ended with ${checked.code}`);
    const packed = await this.sh(people, "python3 /history.py pack /history.jsonl /history.json.gz");
    if (packed.code !== 0) throw new Error(`the history was not packed: ${packed.err}`);
    return { verdict: JSON.parse(checked.out) as Verdict, history: new History(await this.client.machine.fs.read(people, "/history.json.gz")) };
  }

  /**
   * For a test that did not get to its end: what its clients had written down until then, judged like any other, or why
   * that is not here. It is nothing if they had not begun.
   */
  async remains(name = "clients"): Promise<{ verdict?: Verdict; history?: History | { none: string } }> {
    const bring = async () => {
      const [people] = await this.client.machine.list({ name });
      if (people?.kind !== "oci" || (await this.sh(people, "test -e /history.jsonl", 10)).code !== 0) return {};
      // Who still waits for an answer has the grace for it, and then writes down that there was none. How long it all took is the last line.
      const ended = await this.sh(people, `touch /done; for i in $(seq 200); do tail -n 1 /history.jsonl | grep -q '"seconds"' && exit 0; sleep 1; done; exit 1`, 220);
      if (ended.code !== 0) throw new Error("the clients did not end");
      return this.judge(people);
    };
    const late = sleep(300_000).then(() => Promise.reject(new Error("the cluster did not answer")));
    return Promise.race([bring(), late]).catch((error: unknown) => ({ history: { none: error instanceof Error ? error.message : String(error) } }));
  }

  /** What is still there of a machine that is not kept any more. Something that was just let go of may take a moment. */
  async leftovers(name: string): Promise<string[]> {
    const { machine, point, disk } = this.client;
    for (let tries = 0; ; tries++) {
      const [machines, points, disks] = await Promise.all([machine.list(), point.list(), disk.list()]);
      // The machine is there still, and has its disks.
      const used = new Set(machines.flatMap((m) => m.devices.flatMap((d) => (d.kind === "block" ? [d.disk] : []))));
      const free = disks.filter((d) => !used.has(d.id));
      const held = tries === 10 ? await this.heldByTheDead(free.filter((d) => Object.entries(d.labels ?? {}).some(([label, of]) => label.startsWith("twincut") && of === name))) : new Set();
      const left = [machines, points, free.filter((d) => !held.has(d.id))].flatMap((some, i) =>
        some.filter((one) => Object.entries(one.labels ?? {}).some(([label, of]) => label.startsWith("twincut") && of === name)).map((one) => `${["machine", "point", "disk"][i]} ${one.name ?? one.id}`),
      );
      if (left.length === 0 || tries === 10) return left;
      await sleep(1000);
    }
  }

  /** Those that a dead worker had: Virtax removes none of them before that one is back and lets go. */
  private async heldByTheDead(disks: readonly Disk[]): Promise<Set<unknown>> {
    const dead = new Set((await this.client.node.list({ kind: "worker" })).filter((w) => w.health === "dead").map((w) => w.name));
    const held = new Set<unknown>();
    for (const disk of disks) {
      await this.client.disk.remove(disk).catch((error: unknown) => {
        if (failed(error) && "worker" in error.failure && error.failure.code === "disk-not-let-go" && dead.has(error.failure.worker)) held.add(disk.id);
        console.log(`disk ${disk.name ?? disk.id} is not removed: ${String(error)}`);
      });
    }
    return held;
  }

  /** The newest one of this name: the one whose place it took may still be there for a while. */
  async current(name: string): Promise<OciMachine> {
    const machine = (await this.client.machine.list({ name })).sort((a, b) => a.made.getTime() - b.made.getTime()).at(-1);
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
    for (const end = Date.now() + 10_000; ; await sleep(100)) {
      if (Date.now() > end) throw new Error(`${machine} takes no commands`);
      // A machine that has just come back may not take a command yet. Then nothing would happen to it.
      const ready = await this.client.machine.exec(machine, ["true"], { timeout: 2 }).then((r) => r.code === 0, () => false);
      if (!ready) continue;
      // It is gone before it can say how that went.
      const said = await this.client.machine.exec(machine, ["sh", "-c", `echo ${key} >/proc/sysrq-trigger`], { timeout: 3 }).then((r) => `code ${r.code} ${Buffer.from(r.errors).toString()}`, (error: unknown) => (isPaused(error) ? undefined : String(error)));
      if (said === undefined) continue;
      console.log(`sysrq ${key}: ${said.trim()}`);
      return;
    }
  }

  /** What there is in the cluster, to find out why something failed. */
  async state(): Promise<string> {
    const nodes = (await this.client.node.list()).map((n) => `${n.name} ${n.kind} ${n.health ?? ""}`);
    const machines = (await this.client.machine.list()).map((m) => `${m.name ?? m.id} ${m.id} on ${m.on ?? "none"}: ${m.phase}, wanted ${m.wanted}`);
    return [...nodes, ...machines].join("\n");
  }

  /** All that the machine's command writes from now on. Once it has ended, nobody can be asked any more. */
  listen(machine: OciMachine): readonly string[] {
    const said: string[] = [];
    const listening = async () => {
      for await (const { line } of this.client.machine.logs(machine, { follow: true })) said.push(line);
    };
    void listening().catch((error: unknown) => said.push(String(error)));
    return said;
  }

  async drop(name?: string): Promise<void> {
    for (const m of await this.client.machine.list({ labels: LABEL, ...(name ? { name } : {}) })) {
      if (m.phase !== "stopped") await this.client.machine.stop(m, { force: true, wait: true }).catch(() => undefined);
      await this.client.machine.remove(m, { disks: "all" }).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.drop();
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

  static async keep(cloud: Cloud, name: string, gate: Omit<GateOptions, "program"> & { program?: Uint8Array }, options: KeeperOptions, show?: (event: KeeperEvent) => void): Promise<Watched> {
    const watched = new Watched(cloud, name, show);
    const program = fs.readFileSync(new URL("../gate/target/release/twincut-gate", import.meta.url));
    watched.keeper = await Keeper.protect(cloud.client, name, { program, ...gate }, { ...options, tell: watched.tell });
    watched.running = watched.keeper.run();
    learn({ guest: (await cloud.sh(await cloud.current(name), "uname -r", 5).catch(() => undefined))?.out.trim() });
    return watched;
  }

  get address(): string {
    return this.keeper.gate.address;
  }

  get gate(): Keeper["gate"] {
    return this.keeper.gate;
  }

  /** The machine that counts. One of the same name may still be on a worker that is gone. */
  async machine(): Promise<OciMachine> {
    const { machine: ip } = await this.gate.status();
    const found = (await this.cloud.client.machine.list({ name: this.name })).find((m) => m.devices.some((d) => d.kind === "net" && d.ip === ip));
    if (found?.kind !== "oci") throw new Error(`no ${this.name} at ${ip}`);
    return found;
  }

  /** How many points were refused since then. */
  refused(since: number): number {
    return this.events.filter((e) => e.what === "refused" && e.at >= since).length;
  }

  rewind(to: Parameters<Keeper["rewind"]>[0]): Promise<boolean> {
    return this.keeper.rewind(to);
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
    note(this.name, event);
    this.show(event);
  };

  /** The next event of this kind that happens after `since`. */
  async next<W extends KeeperEvent["what"]>(what: W, since: number, patience = 60_000): Promise<Extract<KeeperEvent, { what: W }>> {
    for (const end = Date.now() + patience; Date.now() < end; await new Promise((r) => setTimeout(r, 5))) {
      const event = this.events.find((e): e is Extract<KeeperEvent, { what: W }> => e.what === what && e.at >= since);
      if (event) return event;
      if (this.events.at(-1)?.what === "given-up") break;
    }
    console.log(await this.cloud.state().catch(String));
    const up = await this.machine().then((m) => this.cloud.sh(m, "cat /proc/uptime", 3)).then((r) => r.out.trim(), String);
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
    const left = await this.cloud.leftovers(this.name);
    if (left.length > 0) throw new Error(`this was left of it: ${left.join(", ")}`);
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
