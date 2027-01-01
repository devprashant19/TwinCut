/**
 * A cluster of three workers that loses the one the machine is on, again and again: one time it is killed, and the
 * next time it is cut off and lives on with the old machine. The clients never reconnect. Each worker comes back
 * afterwards, and what the clients were told is checked at the end.
 *
 * With "standby", a second machine on the third worker does everything again beside it, and takes over.
 *
 *   live/cluster.sh up && tsx live/workers.ts [ROUNDS] [standby]   each server is a container on this one
 *   live/servers.sh up && tsx live/workers.ts [ROUNDS] servers     they are really apart
 */
import { Cloud, MIB, PROOF, save, show, sleep, table, tooMuch, verdictTable, Watched } from "./cloud.js";
import { apart, Calls, cluster, LOST, serversTable, who } from "./servers.js";

const rounds = Number(process.argv[2] ?? 4);
const standby = process.argv.includes("standby");
const name = apart ? "servers" : standby ? "workers-standby" : "workers";
const cloud = await Cloud.open("workers");
const calls = new Calls(cloud.client);
const servers = who();
// About twice the longest wait in any run so far, in seconds.
const limit = apart ? 80 : 30;
const about = { software: "redis 7.4, nothing on disk", workers: 3, dead_after_s: Number(process.env.DEAD_AFTER ?? 30), asked_for: rounds, longest_wait_limit_s: limit };
const lost: { how: string; from: string; to: string | undefined; back_ms: number; point_age_ms: number; refused_first: number; worker_dead_ms?: number }[] = [];
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
let code = 1;
let away: string | undefined;
try {
  const { node, machine } = cloud.client;
  const alive = async (worker: string) => (await node.list({ kind: "worker" })).some((w) => w.name === worker && w.health === "alive");
  // Of servers that are apart, "two" has the processor that can do least, and a machine from there can go on anywhere.
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"], { on: "two" });
  // And "three" is never lost, since its job has to end those of the others. So the gate goes there, and the clients.
  for (const other of apart ? ["one", "two"] : []) await node.exclude(other);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3, standby });
  for (const other of apart ? ["one", "two"] : []) await node.include(other);
  const gate = (await machine.get(kept.gate.machine)).on;
  if (!gate || gate === "two") throw new Error(`the gate is on ${gate}, and so is the machine`);
  // Clients that were lost with a worker could not say what they were told.
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB, on: gate });
  await cloud.put(people, PROOF);

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 3600 --stop /done --rate 150 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  if (standby) await kept.next("second", 0);
  await sleep(3000);
  for (let i = 0; i < rounds; i++) {
    // A server that was reset does not always come back.
    const how = apart || i % 2 ? "cut" : "kill";
    await sleep(1000 + Math.random() * 3000);
    const old = await kept.machine();
    const from = old.on!;
    if (from === gate) throw new Error(`the machine is on ${gate}, and so is its gate`);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how} ${from}`);
    away = from;
    cluster(how, from);
    const seen = await kept.next("lost", at, 120_000);
    const back = await kept.next("recovered", at, 300_000);
    const { gate: figures, age, took, to } = back.recovery;
    if (standby && !back.recovery.second) throw new Error("the second machine did not take over");
    const round = { how: LOST[how], why: seen.why, second: standby, from, to, noticed_ms: seen.at - at, back_ms: back.at - at, point_age_ms: age, refused_first: kept.refused(at), too_far_first: kept.events.filter((e) => e.what === "too-far" && e.at >= at).length, ...figures, took };
    lost.push(round);
    // What was too far away once is not tried again for a while.
    const far = kept.events.find((e) => e.what === "too-far" && e.worker !== from && e.worker !== gate);
    if ((to === gate && !far) || to === from) throw new Error(`the machine came back on ${to}`);
    // The one that was cut off still runs the old machine when it returns.
    cluster("join", from);
    away = undefined;
    // It counts as alive for a while whatever happens. It is back once it has let go of the old machine.
    const holds = async () => (await machine.list({ name: "redis" })).some((m) => m.on === from && m.id === old.id);
    for (const end = Date.now() + 180_000; (await holds()) || !(await alive(from)); await sleep(200)) {
      if (Date.now() > end) throw new Error(`${from} did not come back after it was ${LOST[how]}`);
    }
    Object.assign(round, calls.dead(from, at));
    await kept.next("point", back.at);
    // It is beside the gate now, and nobody takes that server away. So the machine alone is, and its copy has to go elsewhere.
    if (to === gate && i < rounds - 1) {
      await node.exclude(gate);
      await sleep(1000);
      const then = Date.now();
      console.log(`--- the machine on ${gate} is removed`);
      await cloud.lose("redis", "removed");
      const noticed = await kept.next("lost", then, 120_000);
      const again = await kept.next("recovered", then, 300_000);
      const { gate: counted, age: since, took: times, to: there } = again.recovery;
      if (there === gate) throw new Error(`the machine came back on ${there}, which takes no more`);
      const alone = { ...round, how: "stayed, and the machine was removed", why: noticed.why, from: gate, to: there, noticed_ms: noticed.at - then, back_ms: again.at - then, point_age_ms: since, refused_first: kept.refused(then), too_far_first: 0, ...counted, took: times };
      lost.push(alone);
      await node.include(gate);
      await kept.next("point", again.at);
    }
    if (standby) await kept.next("second", back.at, 120_000);
  }
  await sleep(3000);
  if (over) throw new Error("the clients were done before the last loss");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);
  const wrong = verdict.ok ? tooMuch({ turns: "strict", refused: lost.reduce((n, l) => n + l.refused_first, 0), longest: verdict.longest_wait_s, limit }) : "the clients were told something wrong";
  save(name, { ...about, rounds: lost, verdict, history, ...(apart ? { servers, servers_afterwards: who() } : {}) }, wrong);
  console.table(lost.map((l) => ({ ...l, took: undefined })));
  if (apart)
    show(`# The server under a Redis was lost ${rounds === 1 ? "once" : `${rounds} times`}

One Virtax cluster on ${servers.length} servers. \`ctl\` has the control node and the storage pool, the others are workers. Redis runs on one of them with nothing on disk. Its gate and its clients are on \`${gate}\`, and never connect a second time.

${serversTable(servers)}

${table(
  ["What happened to the server", "Redis was on", "It came back on", "after", "from a point that was", "Virtax called the server dead after"],
  lost.map((l) => [l.how, l.from, l.to ?? "", seconds(l.back_ms), `${seconds(l.point_age_ms)} old`, l.worker_dead_ms ? seconds(l.worker_dead_ms) : "it was back before that"]),
)}

${verdictTable(verdict)}
`);
  await kept.stop();
  code = wrong ? 1 : 0;
} catch (error) {
  console.error(error);
  save(name, { ...about, rounds: lost, ...(await cloud.remains()) }, error);
  if (apart) show(`# The test did not get to its end\n\n\`\`\`\n${String(error)}\n\`\`\`\n`);
  // The next test needs all of them.
  if (away) cluster("join", away);
} finally {
  calls.stop();
  await cloud.close();
}
process.exit(code);
