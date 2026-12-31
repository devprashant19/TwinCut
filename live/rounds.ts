/**
 * Redis with nothing on disk, eight clients that never reconnect, and a machine that keeps dying.
 * Every answer the clients were told is checked afterwards by a program that knows nothing of the gate.
 *
 * With free turns the gate may refuse a recovery. That leaves clients waiting, and is written down as
 * what it is; it must never leave them with a wrong answer.
 *
 * With "full", clients ask as fast as they get answers, and points are as far apart as a keeper takes them
 * when nobody says otherwise. A copy then has the most to catch up on.
 *
 * With "standby", a second machine does everything again beside the first one, and takes over.
 *
 *   tsx live/rounds.ts [ROUNDS] [strict|queued|free] [ROUNDS OF REQUESTS PER SECOND AND CLIENT | full] [standby]
 */
import { Cloud, DEATHS, MIB, save, sleep, Watched, type Death } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 8);
const turns = (["queued", "free"] as const).find((t) => t === process.argv[3]) ?? "strict";
const full = process.argv[4] === "full";
const standby = process.argv.includes("standby");
const rate = full ? 0 : Number(process.argv[4] ?? 150);
const every = full ? 30_000 : 4000;
const name = full ? "full" : rounds > 50 ? "long" : "rounds";
const cloud = await Cloud.open("rounds");
let code = 1;
try {
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: ({ full: 4096, long: 3072, rounds: 1024 }[name]) * MIB });
  await cloud.put(people, { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py" });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379], turns }, { every, keep: 3, standby });
  if (standby) await kept.next("second", 0);

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds ${rounds * (full ? 60 : 10)} --rate ${rate} --grace ${full ? 180 : 60} --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  const refusals = () => kept.events.filter((e) => e.what === "refused").length;
  const deaths: { how: Death; second: boolean; noticed_ms: number; back_ms: number; point_age_ms: number; refused_first: number; fed_again: number; compared: number; probe_ms: number; replay_ms: number; down_ms: number; took: object }[] = [];
  let refused: string | undefined;
  for (let i = 0; i < rounds; i++) {
    const how = DEATHS[i % DEATHS.length]!;
    // Anywhere between two points, and with full load rather in the later half.
    await sleep(full ? 12_000 + Math.random() * 16_000 : 1000 + Math.random() * 4000);
    const at = Date.now();
    const before = refusals();
    console.log(`--- ${i + 1} of ${rounds}: ${how}`);
    await cloud.lose("redis", how);
    const lost = await kept.next("lost", at);
    const back = await kept.next("recovered", at, full ? 180_000 : 60_000).catch((error: unknown) => {
      const end = kept.events.at(-1);
      if (turns !== "free" || end?.what !== "given-up") throw error;
      refused = end.why;
    });
    if (!back) break;
    const { gate, age, took, second = false } = back.recovery;
    deaths.push({ how, second, noticed_ms: lost.at - at, back_ms: back.at - at, point_age_ms: age, refused_first: refusals() - before, ...gate, took });
    await kept.next("point", back.at);
    if (standby) await kept.next("second", back.at);
  }
  const early = over;
  if (early) console.log("the clients were done before the last death");
  const said = await load;
  console.log(said.out, said.err);
  const checked = await cloud.sh(people, "python3 /check.py /history.jsonl");
  console.log(checked.out, checked.err);
  if (!checked.out) throw new Error(`the checker ended with ${checked.code}`);
  const verdict = JSON.parse(checked.out) as { ok: boolean; lost: number; doubled: number; wrong: object };
  save(`${name}-${turns}${standby ? "-standby" : ""}`, { turns, every_ms: every, rate, answers_per_second: (JSON.parse(said.out) as { per_second: number }).per_second, software: "redis 7.4, nothing on disk", asked_for: rounds, recovered: deaths.length, ...(refused ? { refused } : {}), rounds: deaths, verdict });
  console.table(deaths.map(({ took: _, ...d }) => d));
  await kept.stop();
  const right = refused ? !verdict.lost && !verdict.doubled && !Object.keys(verdict.wrong).length : verdict.ok;
  const all = !standby || deaths.every((d) => d.second);
  if (!all) console.log("the second machine did not take over each time");
  code = right && all && !early ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  await cloud.close();
}
process.exit(code);
