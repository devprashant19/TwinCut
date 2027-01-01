/**
 * What happens when parts of TwinCut itself die, under load. Most of the time the clients never connect again. Where
 * their connections break with the gate they do, and what they were told before has to be there still.
 *
 *   tsx live/faults.ts
 */
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { OciMachine } from "virtax";
import { Cloud, MIB, PROOF, save, sleep, Watched } from "./cloud.js";

const REDIS = "docker.io/library/redis:7.4-alpine";
const POINTS = { every: 3000, keep: 3 };

interface Fault {
  readonly name: string;
  /** Whether the clients' own connections are to survive it. */
  readonly held: boolean;
  readonly sync?: boolean;
  readonly strike: (cloud: Cloud, name: string, kept: Watched, people: OciMachine) => Promise<Watched>;
}

/** Redis crashes at this when it is told to allow it. It says what its connection said last. */
const CRASH = `python3 -c '
import socket, sys
s = socket.create_connection((sys.argv[1], 6379)); s.sendall(b"DEBUG SEGFAULT\\r\\n")
try: print("told", s.recv(100))
except OSError as e: print(type(e).__name__)
'`;

/** A keeper in a process of its own, so that it can be killed. */
const keeperProcess = (name: string) => {
  const main = fileURLToPath(new URL("../apps/cli/src/main.ts", import.meta.url));
  const child = spawn("pnpm", ["exec", "tsx", main, "keep", name, "--json", "--every", "3"], { stdio: ["ignore", "pipe", "inherit"], detached: true });
  const said = (what: string) => new Promise<void>((done) => child.stdout.on("data", (d: Buffer) => String(d).includes(`"${what}"`) && done()));
  return { said, kill: () => process.kill(-child.pid!, "SIGKILL") };
};

const lateCopies = async (cloud: Cloud, name: string, since: number) => {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(2)) {
    const machine = await cloud.current(name).catch(() => undefined);
    if (machine?.phase === "running" && Date.now() > since) return machine;
  }
  throw new Error("no copy came up");
};

/** One process holds the connections, and its child is the gate. */
const GATE_DIES = `pkill -9 -P "$(pgrep -o -f '^/twincut/gate run')"`;

const FAULTS: readonly Fault[] = [
  {
    name: "the copy dies while it is brought up to date",
    held: true,
    strike: async (cloud, name, kept) => {
      const at = Date.now();
      const before = (await cloud.current(name)).id;
      await cloud.lose(name, "removed");
      let copy: OciMachine;
      do copy = await lateCopies(cloud, name, at);
      while (copy.id === before);
      await cloud.client.machine.stop(copy, { force: true }).catch(() => undefined);
      await kept.next("refused", at).catch(() => undefined);
      await kept.next("recovered", at);
      return kept;
    },
  },
  {
    name: "a request crashes the software, and its copy too",
    held: true,
    strike: async (cloud, _, kept, people) => {
      const at = Date.now();
      const { out } = await cloud.sh(people, `${CRASH} ${kept.address}`);
      const cut = await kept.next("cut", at);
      await kept.next("recovered", cut.at);
      if (out.trim() !== "ConnectionResetError") throw new Error(`its own client was told ${out}`);
      return kept;
    },
  },
  {
    name: "the keeper dies during a recovery, and another goes on",
    held: true,
    strike: async (cloud, name, kept) => {
      await kept.leave();
      const other = keeperProcess(name);
      const said = other.said("lost");
      await sleep(4000);
      const at = Date.now();
      await cloud.lose(name, "kernel panic");
      await said;
      await sleep(Math.random() * 400);
      other.kill();
      console.log(`the keeper was killed ${Date.now() - at} ms after the machine`);
      await sleep(1000);
      const next = await Watched.takeOver(cloud, name, POINTS);
      await next.next("recovered", at);
      return next;
    },
  },
  {
    name: "the keeper dies together with the machine, and a second one stands by",
    held: true,
    strike: async (cloud, name, kept) => {
      await kept.leave();
      const first = keeperProcess(name);
      await first.said("point");
      const second = await Watched.takeOver(cloud, name, POINTS);
      await sleep(2000);
      const did = second.events.filter((e) => e.what !== "standing-by");
      if (did.length > 0) throw new Error(`two keepers were at work: ${JSON.stringify(did)}`);
      const at = Date.now();
      first.kill();
      await cloud.lose(name, "kernel panic");
      await second.next("recovered", at);
      return second;
    },
  },
  {
    name: "the gate's process dies",
    held: true,
    strike: async (cloud, _, kept) => {
      const at = Date.now();
      await cloud.sh(kept.gate.machine, GATE_DIES);
      await kept.next("recovered", at);
      return kept;
    },
  },
  {
    name: "the gate's process and the machine die together",
    held: true,
    strike: async (cloud, name, kept) => {
      // A machine takes no command while a point is taken of it, and would be replaced before it could be crashed.
      await kept.next("point", Date.now());
      const at = Date.now();
      await Promise.all([cloud.lose(name, "kernel panic"), cloud.sh(kept.gate.machine, GATE_DIES)]);
      await kept.next("recovered", at);
      return kept;
    },
  },
  {
    name: "the gate's process dies, and the one that holds its connections",
    held: false,
    strike: async (cloud, _, kept) => {
      const at = Date.now();
      await cloud.sh(kept.gate.machine, "pkill -9 -f '^/twincut/gate run'");
      await kept.next("recovered", at);
      return kept;
    },
  },
  {
    name: "the gate's machine dies, and with it the end of its log",
    held: false,
    strike: async (cloud, _, kept) => {
      const at = Date.now();
      cloud.killHypervisor(kept.gate.machine);
      // The machine goes on, and nothing of what clients were told is asked of that log.
      const again = await kept.next("new-log", at, 90_000);
      await kept.next("point", again.at);
      return kept;
    },
  },
  {
    name: "the gate's machine dies, with --sync",
    held: false,
    sync: true,
    strike: async (cloud, _, kept) => {
      const at = Date.now();
      cloud.killHypervisor(kept.gate.machine);
      await kept.next("recovered", at, 90_000);
      return kept;
    },
  },
];

const results = [];
let failures = 0;
const only = process.argv[2];
for (const [i, fault] of FAULTS.entries()) {
  if (only && !fault.name.includes(only)) continue;
  const name = `redis-f${i}`;
  const cloud = await Cloud.open(name);
  try {
    console.log(`=== ${fault.name}`);
    await cloud.machine(name, REDIS, ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no", "--enable-debug-command", "yes"]);
    const people = await cloud.machine(`${name}-clients`, "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 512 * MIB });
    await cloud.put(people, PROOF);
    let kept = await Watched.keep(cloud, name, { ports: [6379], ...(fault.sync ? { sync: true } : {}) }, POINTS);
    const again = fault.held ? "" : "--again";
    const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 25 --stop /done --rate 100 --grace 90 ${again} --out /history.jsonl`);
    await sleep(5000 + Math.random() * 2000);
    kept = await fault.strike(cloud, name, kept, people);
    console.log((await load).out);
    const { verdict, history } = await cloud.judge(people);
    if (!verdict.ok) failures++;
    results.push({ fault: fault.name, clients: fault.held ? "never connect again" : "connect again", verdict, history });
    await kept.stop();
  } catch (error) {
    failures++;
    console.error(error);
    results.push({ fault: fault.name, error: String(error), ...(await cloud.remains(`${name}-clients`)) });
  } finally {
    await cloud.close();
  }
}
save("faults", { software: "redis 7.4, nothing on disk", results }, failures ? `${failures} of ${results.length} did not go as they should` : undefined);
process.exit(failures ? 1 : 0);
