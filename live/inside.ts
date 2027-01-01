/**
 * A cluster of three workers in which nobody outside looks after the machine. The keepers run in the cluster as well,
 * so TwinCut has nothing left that is in one place only. The clients are on one worker. The other two are lost in
 * turn, with everything that is there at the time: the machine, its gate, the gate's mirror, the keeper at work. The
 * clients never reconnect, and what they were told is checked at the end.
 *
 *   live/cluster.sh up && tsx live/inside.ts [ROUNDS]
 */
import { execFile, execFileSync } from "node:child_process";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { NodeName } from "virtax";
import { Gate, staffOf, type GateStatus, type KeeperEvent } from "@twincut/keeper";
import { Cloud, MIB, note, PROOF, save, sleep } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 6);
const script = fileURLToPath(new URL("cluster.sh", import.meta.url));
const main = fileURLToPath(new URL("../apps/cli/dist/main.js", import.meta.url));
const cluster = (what: "kill" | "cut" | "join", worker: NodeName) => execFileSync(script, [what, worker], { stdio: "inherit" });
const twincut = async (...words: string[]) => (await promisify(execFile)(process.execPath, [main, ...words])).stdout;

/**
 * A machine may not open a connection to a server of its cluster. Where the API has a name for the outside, machines
 * use that. This cluster has none, so its host passes their calls on.
 */
const OUTSIDE = "172.30.0.1";
const door = net.createServer((from) => {
  const to = net.connect(7400, process.env.VIRTAX_API);
  from.pipe(to).pipe(from);
  for (const end of [from, to]) end.on("error", () => (from.destroy(), to.destroy()));
});
await new Promise<void>((resolve, reject) => door.once("error", reject).listen(7400, OUTSIDE, resolve));

const cloud = await Cloud.open("inside");
const about = { software: "redis 7.4, nothing on disk", workers: 3, dead_after_s: Number(process.env.DEAD_AFTER ?? 30), asked_for: rounds };
const lost: object[] = [];
let code = 1;
try {
  const { node, machine, secret } = cloud.client;
  const [first, second, third] = (await node.list({ kind: "worker" })).map((w) => w.name);
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: third! });
  await cloud.put(people, PROOF);
  await node.exclude(third!);
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: first! });

  const begun = Date.now();
  console.log(await twincut("keep", "redis", "--port", "6379", "--every", "4", "--mirror", "--json", "--in-cluster", "--api", OUTSIDE));
  console.log(`two keepers are in the cluster ${Date.now() - begun} ms after that, and nothing is left here`);
  const address = (await Gate.find(cloud.client, "redis"))!.address;

  /** What the gate says now, unless nobody can ask it. */
  const ask = async (): Promise<{ gate: Gate; status: GateStatus } | undefined> => {
    const gate = await Gate.find(cloud.client, "redis");
    const status = await Promise.race([gate?.status().catch(() => undefined), sleep(2000)]);
    return gate && status ? { gate, status } : undefined;
  };
  const at = async (worker: NodeName) => {
    const keeper = (await ask())?.status.keeper;
    const keepers = (await staffOf(cloud.client, "redis")).filter((k) => k.machine.on === worker).map((k) => (k.as === keeper ? "the keeper at work" : "the other keeper"));
    const others = (await machine.list()).filter((m) => m.on === worker && m.phase === "running");
    const named = { redis: "the machine", "redis-gate": "its gate", "redis-mirror": "the gate's mirror" };
    return { keeper, what: [...Object.entries(named).filter(([name]) => others.some((m) => m.name === name)).map(([, what]) => what), ...keepers] };
  };
  /** All that the keepers of now have said. */
  const told = async () => {
    const events: KeeperEvent[] = [];
    for (const one of await staffOf(cloud.client, "redis")) {
      const lines = (async () => {
        for await (const { line } of machine.logs(one.machine)) if (line.startsWith("{")) events.push(JSON.parse(line) as KeeperEvent);
      })();
      await Promise.race([lines.catch(() => undefined), sleep(5000)]);
    }
    return events.sort((a, b) => a.at - b.at);
  };
  /** Everything that can be found out about the keepers, for when they do not do what they should. */
  const keepersNow = async () => {
    const about: string[] = [];
    for (const { id, on, phase, labels, env } of (await machine.list()).filter((m) => m.kind === "oci").filter((m) => m.name?.includes("keeper"))) {
      const said: string[] = [];
      const reads = (async () => {
        for await (const { line } of machine.logs(id)) if (!line.includes('"what":"point"')) said.push(line);
      })();
      const how = await Promise.race([reads.then(() => "all", String), sleep(5000).then(() => "no end")]);
      about.push(`${id} ${String(env.TWINCUT_KEEPER)} on ${on}: ${phase} ${JSON.stringify(labels)}; its log (${how}):\n  ${said.slice(-20).join("\n  ")}`);
    }
    return [...about, JSON.stringify((await node.list({ kind: "worker" })).map((w) => [w.name, w.health]))].join("\n");
  };
  const until = async (what: string, is: () => Promise<boolean>, patience = 180_000) => {
    for (const end = Date.now() + patience; !(await is().catch(() => false)); await sleep(200))
      if (Date.now() > end) throw new Error(`${what}: not within ${patience} ms. ${JSON.stringify((await ask())?.status)}\n${await keepersNow()}`);
  };
  const whole = async () => {
    const now = await ask();
    const on = (await staffOf(cloud.client, "redis")).map((k) => k.machine.on);
    return now?.status.state === "live" && now.status.mirror === "whole" && now.status.keeper !== null && now.status.points.some((p) => p.ready) && new Set(on).size === 2;
  };
  await until("everything is there twice", whole);

  const load = cloud.sh(people, `python3 -u /clients.py ${address}:6379 --clients 8 --seconds 7200 --stop /done --rate 100 --grace 180 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  for (let i = 0; i < rounds; i++) {
    const how = i % 4 < 2 ? "kill" : "cut";
    const from = i % 2 ? second! : first!;
    await sleep(3000 + Math.random() * 3000);
    const before = await at(from);
    const when = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how} ${from}, with ${before.what.join(", ") || "nothing of ours"}`);
    cluster(how, from);
    await until("the machine is back", async () => {
      const now = await ask();
      const on = (await machine.list({ name: "redis" })).filter((m) => m.on !== from && m.phase === "running");
      return now?.status.state === "live" && now.gate.machine.on !== from && on.length > 0 && now.status.keeper !== null && !(await at(from)).what.includes("the keeper at work");
    });
    const back = Date.now() - when;
    const after = (await ask())?.status.keeper;
    lost.push({ how: how === "kill" ? "killed" : "cut off from the network", worker: from, lost: before.what, back_ms: back, another_keeper: after !== before.keeper });
    console.log(`back after ${back} ms`);
    for (const event of (await told()).filter((e) => e.at >= when && e.what !== "point")) {
      note("redis", event);
      console.log(JSON.stringify(event));
    }
    cluster("join", from);
    await until(`${from} is back`, async () => (await node.get(from)).health === "alive");
    await until("everything is there twice again", whole);
  }
  if (over) throw new Error("the clients were done before the last loss");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);

  console.log(await twincut("events", "redis"));
  await twincut("unkeep", "redis");
  const left = [...(await machine.list()).map((m) => m.name).filter((name) => name?.startsWith("redis-")), ...(await secret.listStores()).map((s) => s.name), ...(await cloud.leftovers("redis"))];
  const wrong = !verdict.ok ? "the clients were told something wrong" : left.length > 0 ? `this was left: ${left.join(", ")}` : undefined;
  save("inside", { ...about, rounds: lost, left, verdict, history }, wrong);
  console.table(lost);
  code = wrong === undefined ? 0 : 1;
} catch (error) {
  console.error(error);
  save("inside", { ...about, rounds: lost, ...(await cloud.remains()) }, error);
} finally {
  door.close();
  await cloud.close();
}
process.exit(code);
