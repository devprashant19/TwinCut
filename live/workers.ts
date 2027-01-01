/**
 * A cluster of three workers that loses the one Redis is on, again and again: its server is killed, or it is cut
 * off and lives on with the old machine. The clients never reconnect. Each worker comes back afterwards, and what
 * the clients were told is checked at the end.
 *
 *   live/cluster.sh up && tsx live/workers.ts [ROUNDS]          each server is a container on this one
 *   live/servers.sh up && tsx live/workers.ts [ROUNDS] servers  they are really apart, and the last one lost stays lost
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { NodeName } from "virtax";
import { Calls, Cloud, MIB, save, sleep, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 4);
const apart = process.argv[3] === "servers";
const script = fileURLToPath(new URL(apart ? "servers.sh" : "cluster.sh", import.meta.url));
type Loss = "kill" | "cut" | "off";
const cluster = (what: Loss | "join", worker: NodeName) => execFileSync(script, [what, worker], { stdio: "inherit" });
const LOST: Record<Loss, string> = { kill: apart ? "reset at once" : "killed", cut: "cut off from the network", off: "powered off for good" };
const loss = (i: number): Loss => (!apart ? (i % 2 ? "cut" : "kill") : i === rounds - 1 ? "off" : i % 2 ? "kill" : "cut");
/** What tells the servers apart. After a reset, a server has another boot id. */
const who = (): object => (apart ? (JSON.parse(execFileSync(script, ["who"], { encoding: "utf8" })) as object) : {});
const cloud = await Cloud.open("workers");
let code = 1;
try {
  const nodes = await cloud.client.node.list({ kind: "worker" });
  const first = nodes[0]?.name;
  const calls = new Calls(cloud.client);
  const before = who();
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: first! });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3 });
  const gate = (await cloud.client.machine.get(kept.gate.machine)).on;
  if (!gate || gate === first) throw new Error(`the gate is on ${gate}, and so is the machine`);
  // Clients that were lost with a worker could not say what they were told.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: gate });
  await cloud.put(people, { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py" });

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 3600 --stop /done --rate 150 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  const lost: object[] = [];
  for (let i = 0; i < rounds; i++) {
    const how = loss(i);
    await sleep(1000 + Math.random() * 3000);
    const from = (await cloud.current("redis")).on!;
    if (from === gate) throw new Error(`the machine is on ${gate}, and so is its gate`);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how} ${from}`);
    cluster(how, from);
    const seen = await kept.next("lost", at);
    const back = await kept.next("recovered", at, 120_000);
    const { gate: figures, age, took, to } = back.recovery;
    // One that was reset may be back before anyone calls it dead.
    const dead = calls.first(from, "dead", at);
    const round = { how: LOST[how], from, to, noticed_ms: seen.at - at, back_ms: back.at - at, point_age_ms: age, ...figures, took, ...(dead ? { worker_dead_ms: dead - at } : {}) };
    lost.push(round);
    if (to === from || to === gate) throw new Error(`the machine came back on ${to}`);
    if (how !== "off") {
      // The one that was cut off still runs the old machine when it returns.
      cluster("join", from);
      if (dead) Object.assign(round, { worker_alive_ms: (await calls.wait(from, "alive", dead)) - at });
    }
    await kept.next("point", back.at);
  }
  await sleep(3000);
  if (over) throw new Error("the clients were done before the last loss");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const checked = await cloud.sh(people, "python3 /check.py /history.jsonl");
  console.log(checked.out, checked.err);
  if (!checked.out) throw new Error(`the checker ended with ${checked.code}`);
  const verdict = JSON.parse(checked.out) as { ok: boolean };
  const servers = apart ? { servers: before, servers_afterwards: who() } : {};
  save(apart ? "servers" : "workers", { software: "redis 7.4, nothing on disk", virtax: nodes[0]?.build, workers: nodes.length, dead_after_s: Number(process.env.DEAD_AFTER), asked_for: rounds, rounds: lost, verdict, ...servers });
  console.table(lost.map((l) => ({ ...l, took: undefined })));
  calls.stop();
  await kept.stop();
  code = verdict.ok ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  await cloud.close();
}
process.exit(code);
