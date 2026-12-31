/**
 * A cluster of three workers that loses the one the gate is on, again and again. A mirror on another worker has the
 * gate's log, and the next gate goes on with every connection. The clients never reconnect. After the first time the
 * gate and the machine are on one worker, and are lost together. What the clients were told is checked at the end.
 *
 *   live/cluster.sh up && tsx live/gates.ts [ROUNDS]
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { NodeName } from "virtax";
import { Cloud, MIB, PROOF, save, sleep, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 4);
const script = fileURLToPath(new URL("cluster.sh", import.meta.url));
const cluster = (what: "kill" | "cut" | "join", worker: NodeName) => execFileSync(script, [what, worker], { stdio: "inherit" });
const cloud = await Cloud.open("gates");
const about = { software: "redis 7.4, nothing on disk", workers: 3, dead_after_s: Number(process.env.DEAD_AFTER ?? 15), asked_for: rounds };
const lost: object[] = [];
let code = 1;
try {
  const { node, machine } = cloud.client;
  const [first, , third] = (await node.list({ kind: "worker" })).map((w) => w.name);
  // Clients that were lost with a worker could not say what they were told. So nothing else goes to theirs.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: third! });
  await cloud.put(people, PROOF);
  await node.exclude(third!);
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: first! });
  const began = Date.now();
  const kept = await Watched.keep(cloud, "redis", { ports: [6379], mirror: true }, { every: 4000, keep: 3 });
  const { address } = kept;
  await kept.next("mirrored", began);

  const load = cloud.sh(people, `python3 -u /clients.py ${address}:6379 --clients 8 --seconds ${rounds * 50 + 10} --rate 150 --grace 180 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  for (let i = 0; i < rounds; i++) {
    const how = i % 2 ? "cut" : "kill";
    await sleep(5000 + Math.random() * 3000);
    const from = (await machine.get(kept.gate.machine)).on;
    const both = (await cloud.current("redis")).on === from;
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how} ${from}, with ${both ? "the gate and the machine" : "the gate"}`);
    cluster(how, from);
    const seen = await kept.next("gate-lost", at, 120_000);
    const gate = await kept.next("gate-back", at, 120_000);
    const back = await kept.next("recovered", gate.at, 120_000);
    if (kept.address !== address) throw new Error(`the next gate is at ${kept.address}, not at ${address}`);
    lost.push({ how: how === "kill" ? "killed" : "cut off from the network", both, from, to: gate.on, noticed_ms: seen.at - at, gate_ms: gate.took, back_ms: back.at - at, point_age_ms: back.recovery.age, ...back.recovery.gate });
    // The one that was cut off still runs the old gate when it returns.
    cluster("join", from);
    await kept.next("mirrored", back.at, 120_000);
    await kept.next("point", back.at);
    if (over) console.log("the clients were done before the last loss");
  }
  const early = over;
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);
  save("gates", { ...about, rounds: lost, verdict, history }, verdict.ok ? undefined : "the clients were told something wrong");
  console.table(lost);
  await kept.stop();
  code = verdict.ok && !early ? 0 : 1;
} catch (error) {
  console.error(error);
  save("gates", { ...about, rounds: lost }, error);
} finally {
  await cloud.close();
}
process.exit(code);
