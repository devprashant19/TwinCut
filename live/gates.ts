/**
 * A cluster of three workers that loses the one the gate is on, again and again. A mirror on another worker has the
 * gate's log, and the next gate goes on with every connection. The clients never reconnect. After the first time the
 * gate and the machine are on one worker, and are lost together. What the clients were told is checked at the end.
 *
 *   live/cluster.sh up && tsx live/gates.ts [ROUNDS]           each server is a container on this one
 *   live/servers.sh up && tsx live/gates.ts [ROUNDS] servers   they are really apart, and the last one lost stays lost
 */
import { Cloud, MIB, PROOF, save, show, sleep, table, verdictTable, Watched } from "./cloud.js";
import { apart, Calls, cluster, LOST, serversTable, who } from "./servers.js";

const rounds = Number(process.argv[2] ?? 4);
const name = apart ? "servers-gates" : "gates";
const cloud = await Cloud.open("gates");
const calls = new Calls(cloud.client);
const servers = who();
const about = { software: "redis 7.4, nothing on disk", workers: 3, dead_after_s: Number(process.env.DEAD_AFTER ?? 15), asked_for: rounds };
const lost: { how: string; both: boolean; from: string; to: string; gate_ms: number; back_ms: number; worker_dead_ms?: number }[] = [];
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
let code = 1;
try {
  const { node, machine } = cloud.client;
  // Clients that were lost with a worker could not say what they were told. So nothing else goes to theirs.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: "three" });
  await cloud.put(people, PROOF);
  await node.exclude("three");
  // So the first gate is on "one". In Virtax that worker makes the disks for all, and here it is the first to go.
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: "two" });
  const began = Date.now();
  const kept = await Watched.keep(cloud, "redis", { ports: [6379], mirror: true }, { every: 4000, keep: 3 });
  const { address } = kept;
  await kept.next("mirrored", began);

  const load = cloud.sh(people, `python3 -u /clients.py ${address}:6379 --clients 8 --seconds 3600 --stop /done --rate 150 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  for (let i = 0; i < rounds; i++) {
    const last = i === rounds - 1;
    const how = apart && last ? "off" : (i % 2 === 0) === apart ? "cut" : "kill";
    await sleep(5000 + Math.random() * 3000);
    const from = (await machine.get(kept.gate.machine)).on;
    const both = (await cloud.current("redis")).on === from;
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how} ${from}, with ${both ? "the gate and the machine" : "the gate"}`);
    cluster(how, from);
    const seen = await kept.next("gate-lost", at, 120_000);
    const gate = await kept.next("gate-back", at, 300_000);
    const back = await kept.next("recovered", gate.at, 120_000);
    if (kept.address !== address) throw new Error(`the next gate is at ${kept.address}, not at ${address}`);
    const round = { how: LOST[how], both, from, to: gate.on, noticed_ms: seen.at - at, gate_ms: gate.took, back_ms: back.at - at, point_age_ms: back.recovery.age, ...back.recovery.gate };
    lost.push(round);
    if (how !== "off") {
      // The one that was cut off still runs the old gate when it returns.
      cluster("join", from);
      await kept.next("mirrored", back.at, 120_000);
    }
    Object.assign(round, calls.dead(from, at));
    await kept.next("point", back.at);
  }
  await sleep(3000);
  if (over) throw new Error("the clients were done before the last loss");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);
  save(name, { ...about, rounds: lost, verdict, history, ...(apart ? { servers, servers_afterwards: who() } : {}) }, verdict.ok ? undefined : "the clients were told something wrong");
  console.table(lost);
  if (apart)
    show(`# The server with the gate was lost ${rounds} times

The gate has every connection, and the log that a machine is brought back with. Here a second machine on another server has that log too. The clients are on \`three\`, and never connect a second time.

${serversTable(servers)}

${table(
  ["What happened to the server", "What was on it", "The gate came back on", "The clients had their answers again after", "Virtax called the server dead after"],
  lost.map((l) => [l.how, l.both ? `${l.from}: the gate and Redis` : `${l.from}: the gate`, l.to, seconds(l.back_ms), l.worker_dead_ms ? seconds(l.worker_dead_ms) : "it was back before that"]),
)}

${verdictTable(verdict)}
`);
  await kept.stop();
  code = verdict.ok ? 0 : 1;
} catch (error) {
  console.error(error);
  save(name, { ...about, rounds: lost, ...(await cloud.remains()) }, error);
  if (apart) show(`# The test did not get to its end\n\n\`\`\`\n${String(error)}\n\`\`\`\n`);
} finally {
  calls.stop();
  await cloud.close();
}
process.exit(code);
