/**
 * The worker with the gate is lost, and with it the gate and its log, since nothing mirrors that here. The machine runs on elsewhere, so nothing
 * that clients were told is lost, but their connections break. The keeper is run as anyone would run it, by a loop
 * that starts it again when it ends. It gives the machine a new gate at the old address, and the clients, who
 * connect again, find it there.
 *
 *   live/cluster.sh up && tsx live/gate-worker.ts
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import type { KeeperEvent } from "@twincut/keeper";
import { Cloud, MIB, PROOF, save, sleep, Watched } from "./cloud.js";
import { Calls, cluster } from "./servers.js";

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
const about = { software: "redis 7.4, nothing on disk", workers: 3, dead_after_s: Number(process.env.DEAD_AFTER ?? 15) };
let loop: Loop | undefined;
let code = 1;
try {
  // So the gate goes to "one", the worker that makes the disks for all.
  const [machineOn, clientsOn] = ["two", "three"];
  // Clients that were lost with a worker could not say what they were told.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: clientsOn });
  await cloud.put(people, PROOF);
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: machineOn });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3 });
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
  console.log(`--- kill ${gateOn}, where the gate is`);
  cluster("kill", gateOn);
  const put = await loop.next("protected", at, 180_000);
  const point = await loop.next("point", put.at, 60_000);
  const { address } = put as Extract<KeeperEvent, { what: "protected" }>;
  if (address !== kept.address) throw new Error(`the new gate is at ${address}, and clients look for ${kept.address}`);
  await sleep(5000);

  await cloud.sh(people, "touch /done");
  console.log((await load).out);
  const { verdict, history } = await cloud.judge(people);
  const [gate] = await cloud.client.machine.list({ name: "redis-gate" });
  const figures = { machine_on: machineOn, gate_on: gateOn, clients_on: clientsOn, new_gate_on: gate?.on, ...calls.dead(gateOn, at), new_gate_ms: put.at - at, new_point_ms: point.at - at };
  save("gate-worker", { ...about, ...figures, verdict, history }, verdict.ok ? undefined : "the clients were told something wrong");
  code = verdict.ok ? 0 : 1;
} catch (error) {
  console.error(error);
  save("gate-worker", { ...about, ...(await cloud.remains()) }, error);
} finally {
  loop?.stop();
  calls.stop();
  await cloud.close();
}
process.exit(code);
