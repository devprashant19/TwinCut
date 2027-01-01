/**
 * The worker with the gate is lost, and with it the gate and its log. The machine runs on elsewhere, so nothing
 * that clients were told is lost, but their connections break. The keeper is run as anyone would run it, by a loop
 * that starts it again when it ends. It gives the machine a new gate at the old address, and the clients, who
 * connect again, find it there.
 *
 *   live/cluster.sh up && tsx live/gate-worker.ts           each server is a container on this one
 *   live/servers.sh up && tsx live/gate-worker.ts servers   they are really apart
 */
import { execFileSync, spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { KeeperEvent } from "@twincut/keeper";
import { Calls, Cloud, MIB, save, show, sleep, verdictTable, Watched, type Verdict } from "./cloud.js";

const apart = process.argv[2] === "servers";
const script = fileURLToPath(new URL(apart ? "servers.sh" : "cluster.sh", import.meta.url));
// One that is only reset may be back before anyone calls it dead, and this is about one that is not.
const how = apart ? "off" : "kill";

/** `twincut keep` in a loop, and what it says. */
class Loop {
  readonly events: KeeperEvent[] = [];
  private child: ReturnType<typeof spawn> | undefined;
  private over = false;
  constructor(private readonly words: string[]) {
    void this.run();
  }
  private async run(): Promise<void> {
    const main = fileURLToPath(new URL("../apps/cli/src/main.ts", import.meta.url));
    for (; !this.over; await sleep(1000)) {
      const child = (this.child = spawn(process.execPath, ["--import", "tsx", main, ...this.words, "--json"], { stdio: ["ignore", "pipe", "inherit"] }));
      createInterface(child.stdout!).on("line", (line) => {
        console.log(line);
        this.events.push(JSON.parse(line) as KeeperEvent);
      });
      const code = await new Promise((done) => child.once("close", done));
      console.log(`the keeper ended with ${String(code)}`);
    }
  }
  async next(what: KeeperEvent["what"], since: number, patience: number): Promise<KeeperEvent> {
    for (const end = Date.now() + patience; Date.now() < end; await sleep(20)) {
      const event = this.events.find((e) => e.what === what && e.at >= since);
      if (event) return event;
    }
    throw new Error(`the keeper did not say "${what}" within ${patience} ms`);
  }
  stop(): void {
    this.over = true;
    this.child?.kill("SIGINT");
  }
}

const cloud = await Cloud.open("gate-worker");
const calls = new Calls(cloud.client);
let loop: Loop | undefined;
let code = 1;
try {
  // The gate goes where nothing else is: to the first worker, the one that a cluster misses most.
  const nodes = await cloud.workers();
  const clientsOn = nodes[1]!.name;
  // Clients that were lost with a worker could not say what they were told.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: clientsOn });
  await cloud.put(people, { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py" });
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: nodes.at(-1)!.name });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3 });
  const { on: machineOn } = await cloud.current("redis");
  const { on: gateOn } = await cloud.client.machine.get(kept.gate.machine);
  if (!gateOn || gateOn === machineOn || gateOn === clientsOn) throw new Error(`the gate is on ${gateOn}, and so is the machine, or its clients`);
  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 3600 --stop /done --rate 100 --again --out /history.jsonl`);
  load.catch(() => undefined);

  const began = Date.now();
  await kept.leave();
  loop = new Loop(["keep", "redis", "--port", "6379", "--every", "4"]);
  await loop.next("point", began, 60_000);
  await loop.next("point", Date.now(), 60_000);
  // Between two points, so that the next one is of the new gate.
  await sleep(1000);
  const at = Date.now();
  console.log(`--- ${how} ${gateOn}, where the gate is`);
  execFileSync(script, [how, gateOn], { stdio: "inherit" });
  const put = await loop.next("protected", at, 180_000);
  const point = await loop.next("point", put.at, 60_000);
  const { address } = put as Extract<KeeperEvent, { what: "protected" }>;
  if (address !== kept.address) throw new Error(`the new gate is at ${address}, and clients look for ${kept.address}`);
  await sleep(5000);

  await cloud.sh(people, "touch /done");
  console.log((await load).out);
  const checked = await cloud.sh(people, "python3 /check.py /history.jsonl");
  console.log(checked.out, checked.err);
  const verdict = JSON.parse(checked.out) as Verdict;
  const [gate] = await cloud.client.machine.list({ name: "redis-gate" });
  const dead = calls.first(gateOn, "dead", at);
  save(`${apart ? "servers" : "workers"}-gate`, {
    software: "redis 7.4, nothing on disk",
    virtax: nodes[0]!.build,
    dead_after_s: Number(process.env.DEAD_AFTER),
    how: apart ? "powered off for good" : "killed",
    machine_on: machineOn,
    gate_on: gateOn,
    clients_on: clientsOn,
    new_gate_on: gate?.on,
    ...(dead ? { worker_dead_ms: dead - at } : {}),
    new_gate_ms: put.at - at,
    new_point_ms: point.at - at,
    verdict,
  });
  show(`# The worker with the gate was lost as well

The gate was on \`${gateOn}\`, and that server was ${apart ? "powered off for good" : "killed"}. Redis ran on, on \`${machineOn}\`. After ${((put.at - at) / 1000).toFixed(1)} s there was a new gate on \`${gate?.on}\`, at the old address. Here the clients connect again when their connection breaks.

${verdictTable(verdict)}
`);
  code = verdict.ok ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  loop?.stop();
  calls.stop();
  await cloud.close();
}
process.exit(code);
