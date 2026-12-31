/**
 * A cluster of three workers that loses the one Redis is on, again and again: its server is killed, or it is cut
 * off and lives on with the old machine. The clients never reconnect. Each worker comes back afterwards, and what
 * the clients were told is checked at the end.
 *
 * With "standby", a second machine on the third worker does everything again beside it, and takes over.
 *
 *   live/cluster.sh up && tsx live/workers.ts [ROUNDS] [standby]
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { NodeName } from "virtax";
import { Cloud, MIB, save, sleep, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 4);
const standby = process.argv.includes("standby");
const script = fileURLToPath(new URL("cluster.sh", import.meta.url));
const cluster = (what: "kill" | "cut" | "join", worker: NodeName) => execFileSync(script, [what, worker], { stdio: "inherit" });
const cloud = await Cloud.open("workers");
let code = 1;
try {
  const alive = async (worker: NodeName) => (await cloud.client.node.get(worker)).health === "alive";
  const [first] = (await cloud.client.node.list({ kind: "worker" })).map((w) => w.name);
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: first! });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3, standby });
  const gate = (await cloud.client.machine.get(kept.gate.machine)).on;
  if (!gate || gate === first) throw new Error(`the gate is on ${gate}, and so is the machine`);
  // Clients that were lost with a worker could not say what they were told.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: gate });
  await cloud.put(people, { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py" });

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds ${rounds * 40 + 10} --rate 150 --grace 120 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  if (standby) await kept.next("second", 0);
  await sleep(3000);
  const lost: object[] = [];
  for (let i = 0; i < rounds; i++) {
    const how = i % 2 ? "cut" : "kill";
    await sleep(1000 + Math.random() * 3000);
    const from = (await kept.machine()).on!;
    if (from === gate) throw new Error(`the machine is on ${gate}, and so is its gate`);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how} ${from}`);
    cluster(how, from);
    const seen = await kept.next("lost", at);
    const back = await kept.next("recovered", at, 120_000);
    const { gate: figures, age, took, to } = back.recovery;
    if (standby && !back.recovery.second) throw new Error("the second machine did not take over");
    lost.push({ how: how === "kill" ? "killed" : "cut off from the network", second: standby, from, to, noticed_ms: seen.at - at, back_ms: back.at - at, point_age_ms: age, ...figures, took });
    if (to === from || to === gate) throw new Error(`the machine came back on ${to}`);
    // The one that was cut off still runs the old machine when it returns.
    cluster("join", from);
    // It counts as alive for a while whatever happens. It is back once it has let go of the old machine.
    const holds = async () => (await cloud.client.machine.list({ name: "redis" })).some((m) => m.on === from);
    while ((await holds()) || !(await alive(from))) await sleep(200);
    await kept.next("point", back.at);
    if (standby) await kept.next("second", back.at, 120_000);
    if (over) console.log("the clients were done before the last loss");
  }
  const early = over;
  const said = await load;
  console.log(said.out, said.err);
  const checked = await cloud.sh(people, "python3 /check.py /history.jsonl");
  console.log(checked.out, checked.err);
  if (!checked.out) throw new Error(`the checker ended with ${checked.code}`);
  const verdict = JSON.parse(checked.out) as { ok: boolean };
  save(standby ? "workers-standby" : "workers", { software: "redis 7.4, nothing on disk", workers: 3, dead_after_s: Number(process.env.DEAD_AFTER ?? 15), asked_for: rounds, rounds: lost, verdict });
  console.table(lost.map((l) => ({ ...l, took: undefined })));
  await kept.stop();
  code = verdict.ok && !early ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  await cloud.close();
}
process.exit(code);
