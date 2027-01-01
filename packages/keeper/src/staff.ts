import { randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import type { Client, Environment, NodeName, OciMachine, Rule, SecretRef } from "virtax";
import { diskFor, hasEnded, HOME, netOf, reason } from "./gate.js";
import { place } from "./place.js";
import { removeMachine, sweepDisks } from "./seat.js";

/** On a machine in which a keeper runs, and on all that it needs. */
export const KEEPER_FOR = "twincut-keeper";

/** On one that has its program. Whoever makes it may die before that. */
const WHOLE = "twincut-keeper-whole";

const IMAGE = "docker.io/library/node:22-alpine";
const MEMORY = 384 << 20;
const PROGRAM = `${HOME}/keeper.mjs`;
const KEY = "api-key";

/** What a keeper in the cluster calls itself. It has the same name again when it is started again. */
const AS = "TWINCUT_KEEPER";

/** How often to look after the others. */
const EVERY_MS = 2_000;

/** How often to look where the API is, if it is a name. */
const LOOKUP_MS = 60_000;

/** An address that the name has no more may be used for this long. Whoever answers there may be one of several, and a connection may be open. */
const REACH_MS = 3_600_000;

/** A worker takes so many rules for each network of a machine. The last one is for all the rest. */
const MOST_RULES = 32;

/** How long one may be without its program. */
const WHOLE_MS = 60_000;

/** How long to wait before one is made again after that failed. */
const AGAIN_MS = 5_000;

export interface StaffOptions {
  /** The keeper's program in one file, for Node.js. It is started with `words`. */
  readonly program: Uint8Array;
  readonly words: readonly string[];
  /** Files that it finds beside itself, by their names. */
  readonly files?: Readonly<Record<string, Uint8Array>>;
  /** The cluster's API as a machine reaches it, and the key for it. Only their machines are given that. */
  readonly api: string;
  readonly key: string;
  /** How many there are, on different workers. Two, unless it says otherwise. */
  readonly count?: number;
  /** Finds the addresses of a name. */
  readonly resolve?: (name: string) => Promise<readonly string[]>;
  readonly image?: string;
  /** How many milliseconds it may take to make one or to move it. The client itself would wait for ever. */
  readonly patience?: number;
}

export type StaffEvent =
  | { readonly what: "staffed"; readonly on: readonly NodeName[] }
  | { readonly what: "keeper-moved"; readonly from: NodeName; readonly to: NodeName; readonly took: number }
  | { readonly what: "short-staffed"; readonly why: string };

/**
 * Keepers that run in the cluster, each in a machine of its own. One of them is at work, and sees to it that there are
 * others, which would go on where it stopped.
 */
export class Staff {
  private next = 0;
  private said = "";
  /** Since when each of them was seen without its program. */
  private readonly unfinished = new Map<string, number>();
  private readonly leaving = new Set<string>();
  /** The one that is being made. */
  private half: OciMachine["id"] | undefined;
  /** The API's addresses, and when each was last seen. */
  private readonly reach = new Map<string, number>();
  private nextLookup = 0;
  private readonly count: number;

  constructor(
    private readonly client: Client,
    private readonly name: string,
    private readonly options: StaffOptions,
  ) {
    this.count = options.count ?? 2;
  }

  /** Does what is due. Where the gate and the machine are, a keeper is the last to be: it is best lost with neither. */
  async tend(gate: OciMachine, machine: OciMachine | undefined, tell: (event: StaffEvent) => void): Promise<void> {
    if (Date.now() < this.next) return;
    this.next = Date.now() + EVERY_MS;
    const say = (event: StaffEvent) => {
      const said = JSON.stringify(event);
      if (said !== this.said) tell(event);
      this.said = said;
    };
    try {
      for (;;) {
        const { well, lost } = await this.within("to look after the keepers", () => this.look());
        for (const { id } of lost) this.remove(id);
        await this.within("to let the keepers reach the API", () => this.follow(well));
        const others = [...(machine ? [machine] : []), gate];
        if (well.length < this.count) await this.within("to make a keeper", (signal) => this.hire(gate, [...well, ...others].map((m) => m.on), signal));
        else if (!well.every(isWhole)) return;
        else if (well.length > this.count) for (const { id } of this.spare(well)) this.remove(id);
        else if (!(await this.spread(gate, well, others, say))) return say({ what: "staffed", on: well.map((m) => m.on).sort() });
      }
    } catch (error) {
      if (this.half) this.remove(this.half);
      this.half = undefined;
      this.next = Date.now() + AGAIN_MS;
      say({ what: "short-staffed", why: reason(error) });
    }
  }

  /**
   * After the loss of a worker there may be two on one, which would be lost together. Once there is another worker, one of
   * them moves there while it runs. Says whether one did.
   */
  private async spread(gate: OciMachine, well: readonly OciMachine[], others: readonly OciMachine[], say: (event: StaffEvent) => void): Promise<boolean> {
    // This one stays where it is.
    const [first, ...rest] = [...well].sort((a, b) => Number(b.env[AS] === inCluster()) - Number(a.env[AS] === inCluster()));
    const settled = [first!];
    for (const one of rest) {
      if (settled.some((m) => m.on === one.on)) {
        const wish = { needs: gate.needs, memory: MEMORY, apart: [...well.filter((m) => m !== one), ...others].map((m) => m.on) };
        const on = await this.within("to find a worker for a keeper", () => place(this.client, wish));
        if (!on || well.some((m) => m.on === on)) return false;
        const began = Date.now();
        try {
          const end = await this.within("to move a keeper", (signal) => this.client.machine.move(one, { to: on, wait: true, signal }));
          // The cluster may call a move off. The call does not fail then, and the machine goes on where it was.
          if (!("arrived" in end)) throw new Error(`a keeper did not move to ${on}: ${"why" in end ? end.why : "something else was asked of it"}`);
          say({ what: "keeper-moved", from: one.on, to: on, took: Date.now() - began });
        } catch (error) {
          // One that cannot move is made again elsewhere.
          say({ what: "short-staffed", why: reason(error) });
          this.remove(one.id);
        }
        return true;
      }
      settled.push(one);
    }
    return false;
  }

  /** One that came so late that another was made in its place. This one stays, and so do enough on different workers. */
  private spare(well: readonly OciMachine[]): readonly OciMachine[] {
    const rank = (m: OciMachine) => (m.env[AS] === inCluster() ? 0 : 1);
    const workers = new Set<NodeName>();
    const first = [...well].sort((a, b) => rank(a) - rank(b));
    const apart = first.filter((m) => !workers.has(m.on) && workers.add(m.on));
    return [...apart, ...first.filter((m) => !apart.includes(m))].slice(this.count);
  }

  /** What is asked for may be on a worker that has just gone, and then nobody answers. */
  private async within<T>(what: string, ask: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const patience = this.options.patience ?? 60_000;
    const signal = AbortSignal.timeout(patience);
    const over = new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(new Error(`it took longer than ${patience / 1000} s ${what}`)), { once: true }));
    return Promise.race([over, ask(signal)]);
  }

  /** Looks where the API is, and throws if no keeper's machine could reach it. */
  async findApi(): Promise<void> {
    const { api, resolve = addressesOf } = this.options;
    const { host } = partsOf(api);
    const found = await resolve(host).catch((error: unknown) => {
      throw new Error(`nobody knows where ${api} is: ${reason(error)}`, { cause: error });
    });
    const own = found.find((ip) => ip.startsWith("127.") || ip === "0.0.0.0");
    if (found.length === 0 || own) throw new Error(`${api} ${own ? `is ${own}, and a machine would look for it in itself` : "has no IPv4 address"}: --api says how the cluster's machines reach its API`);
    for (const ip of found) this.reach.set(ip, Date.now());
    for (const [ip, seen] of this.reach) if (Date.now() - seen > REACH_MS) this.reach.delete(ip);
    if (this.reach.size >= MOST_RULES) throw new Error(`${api} has ${this.reach.size} addresses, and the rules of a machine have room for ${MOST_RULES - 1}`);
  }

  /** A name may get other addresses while a keeper lives. Whoever is at work sees to it that all of them may go there. */
  private async follow(keepers: readonly OciMachine[]): Promise<void> {
    if (Date.now() >= this.nextLookup) {
      // Another one may have seen some that this one has not.
      if (this.reach.size === 0) for (const { to } of keepers.flatMap(allowed)) if (to.endsWith("/32")) this.reach.set(to.slice(0, -3), Date.now());
      // If nobody can say now where it is, it is where it was.
      await this.findApi().catch((error: unknown) => {
        if (this.reach.size === 0 || this.reach.size >= MOST_RULES) throw error;
      });
      this.nextLookup = Date.now() + LOOKUP_MS;
    }
    const rules = this.rules();
    const goal = JSON.stringify(rules.map((rule) => rule.to));
    for (const one of keepers) {
      const { name, egress } = netOf(one);
      if (typeof egress === "boolean" || JSON.stringify(egress.map((rule) => rule.to)) !== goal) await this.client.machine.setEgress(one, name, rules);
    }
  }

  /** A keeper's machine speaks to the cluster's API and to nobody else. */
  private rules(): Rule[] {
    const { port } = partsOf(this.options.api);
    return [...[...this.reach.keys()].sort().map((ip) => ({ action: "allow", protocol: "tcp", to: `${ip}/32`, ports: [port] }) as const), { action: "deny", to: "0.0.0.0/0" }];
  }

  /** On a worker that is gone, it takes a while. */
  private remove(id: OciMachine["id"]): void {
    if (this.leaving.has(id)) return;
    this.leaving.add(id);
    void removeMachine(this.client, id, "all")
      .catch(() => undefined)
      .finally(() => this.leaving.delete(id));
  }

  private async look(): Promise<{ well: OciMachine[]; lost: OciMachine[] }> {
    const [machines, workers] = await Promise.all([theStaff(this.client, this.name), this.client.node.list({ kind: "worker" })]);
    const dead = new Set(workers.filter((w) => w.health === "dead").map((w) => w.name));
    const isWell = (machine: OciMachine) => {
      if (dead.has(machine.on) || hasEnded(machine)) return false;
      if (isWhole(machine)) return true;
      const since = this.unfinished.get(machine.id) ?? Date.now();
      this.unfinished.set(machine.id, since);
      return Date.now() - since < WHOLE_MS;
    };
    const well = machines.filter((m) => !this.leaving.has(m.id) && isWell(m));
    return { well, lost: machines.filter((m) => !well.includes(m)) };
  }

  private async hire(gate: OciMachine, apart: readonly NodeName[], signal: AbortSignal): Promise<void> {
    const { client, name, options } = this;
    const { fs, device } = client.machine;
    const labels = { [KEEPER_FOR]: name };
    const make = async () => {
      const from = await diskFor(client, name, options.image ?? IMAGE, { name: `${name}-keeper`, labels });
      const on = await place(client, { needs: gate.needs, memory: MEMORY, apart });
      const env: Environment["env"] = { VIRTAX_API: options.api, VIRTAX_API_KEY: await theKey(client, name, options.key), [AS]: randomUUID().slice(0, 8) };
      return await client.machine.create(
        {
          name: `${name}-keeper`,
          labels,
          ...(on ? { on } : {}),
          from,
          cpus: 1,
          memory: MEMORY,
          env,
          whenItEnds: "restart",
          command: ["sh", "-c"],
          args: [`until [ -e ${PROGRAM} ]; do sleep 0.1; done; exec node ${PROGRAM} "$@"`, "keeper", ...options.words],
          devices: [device.net({ name: "eth0", network: netOf(gate).network, egress: this.rules() })],
        },
      );
    };
    const { id } = await make().catch(async (error: unknown) => {
      // The next try makes a disk of its own.
      await sweepDisks(client, labels).catch(() => undefined);
      throw error;
    });
    // Whoever waited for this has given it up by now.
    if (signal.aborted) return this.remove(id);
    this.half = id;
    await client.machine.until(id, "running", { signal });
    await fs.mkdir(id, HOME);
    for (const [file, bytes] of Object.entries(options.files ?? {})) await fs.write(id, `${HOME}/${file}`, bytes, { mode: 0o755 });
    await fs.write(id, `${PROGRAM}.new`, options.program);
    await fs.rename(id, `${PROGRAM}.new`, PROGRAM);
    await client.machine.update(id, { labels: { ...labels, [WHOLE]: "yes" } });
    this.half = undefined;
  }
}

const isWhole = (machine: OciMachine) => WHOLE in (machine.labels ?? {});

async function theStaff(client: Client, name: string): Promise<OciMachine[]> {
  const machines = await client.machine.list({ labels: { [KEEPER_FOR]: name } });
  return machines.filter((m): m is OciMachine => m.kind === "oci");
}

/** As the client reads it: with `https://` it is a name for the outside, and otherwise the cluster's own or an address. */
function partsOf(api: string): { readonly host: string; readonly port: number } {
  const name = /^https:\/\/([^/]+)\/?$/.exec(api)?.[1];
  return name ? { host: name, port: 443 } : { host: api.replace(/:\d+$/, ""), port: 7400 };
}

const addressesOf = async (name: string): Promise<string[]> => (await lookup(name, { all: true, family: 4 })).map((found) => found.address);

const allowed = (machine: OciMachine): readonly Rule[] => {
  const { egress } = netOf(machine);
  return typeof egress === "boolean" ? [] : egress.filter((rule) => rule.action === "allow");
};

/** The cluster keeps the key as a secret, so that no list of machines shows it. */
async function theKey(client: Client, name: string, key: string): Promise<SecretRef> {
  const labels = { [KEEPER_FOR]: name };
  const [there] = await client.secret.listStores({ labels });
  return client.secret.ref(there ?? (await client.secret.createStore({ name: `${name}-keeper`, labels, secrets: { [KEY]: key } })), KEY);
}

/** The keepers of this machine in the cluster, and what the gate calls each. */
export async function staffOf(client: Client, name: string): Promise<readonly { readonly as: string; readonly machine: OciMachine }[]> {
  return (await theStaff(client, name)).filter(isWhole).map((machine) => ({ as: String(machine.env[AS]), machine }));
}

/** What this program is called if it is one of them. */
export const inCluster = (): string | undefined => process.env[AS];

/** Takes all of them away, and what the cluster kept for them. */
export async function dismiss(client: Client, name: string): Promise<void> {
  const labels = { [KEEPER_FOR]: name };
  // One of them may just be making another.
  for (let quiet = 0; quiet < 2; ) {
    const there = await theStaff(client, name);
    await Promise.all(there.map(({ id }) => removeMachine(client, id, "all")));
    quiet = there.length > 0 ? 0 : quiet + 1;
    if (quiet === 1) await new Promise((r) => setTimeout(r, 300));
  }
  for (const store of await client.secret.listStores({ labels })) await client.secret.removeStore(store);
  await sweepDisks(client, labels);
}
