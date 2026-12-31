/**
 * Redis with nothing on disk, eight clients that never reconnect, and a machine that keeps dying.
 * Every answer the clients were told is checked afterwards by a program that knows nothing of the gate.
 *
 * With free turns the gate may refuse a recovery. That leaves clients waiting, and is written down as
 * what it is; it must never leave them with a wrong answer.
 *
 *   tsx live/rounds.ts [ROUNDS] [strict|free] [REQUESTS PER SECOND AND CLIENT]
 */
import { Cloud, DEATHS, MIB, save, sleep, Watched, type Death } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 8);
const turns = process.argv[3] === "free" ? "free" : "strict";
const rate = Number(process.argv[4] ?? 150);
const long = rounds > 50;
const cloud = await Cloud.open("rounds");
let code = 1;
try {
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: (long ? 3072 : 1024) * MIB });
  await cloud.put(people, { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py" });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379], turns }, { every: 4000, keep: 3 });

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds ${rounds * 10} --rate ${rate} --grace 60 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  const refusals = () => kept.events.filter((e) => e.what === "refused").length;
  const deaths: { how: Death; noticed_ms: number; back_ms: number; point_age_ms: number; refused_first: number; fed_again: number; compared: number; probe_ms: number; replay_ms: number; down_ms: number; took: object }[] = [];
  let refused: string | undefined;
  for (let i = 0; i < rounds; i++) {
    const how = DEATHS[i % DEATHS.length]!;
    await sleep(1000 + Math.random() * 4000);
    const at = Date.now();
    const before = refusals();
    console.log(`--- ${i + 1} of ${rounds}: ${how}`);
    await cloud.lose("redis", how);
    const lost = await kept.next("lost", at);
    const back = await kept.next("recovered", at).catch((error: unknown) => {
      const end = kept.events.at(-1);
      if (turns === "strict" || end?.what !== "given-up") throw error;
      refused = end.why;
    });
    if (!back) break;
    const { gate, age, took } = back.recovery;
    deaths.push({ how, noticed_ms: lost.at - at, back_ms: back.at - at, point_age_ms: age, refused_first: refusals() - before, ...gate, took });
    await kept.next("point", back.at);
  }
  const early = over;
  if (early) console.log("the clients were done before the last death");
  const said = await load;
  console.log(said.out, said.err);
  const checked = await cloud.sh(people, "python3 /check.py /history.jsonl");
  console.log(checked.out, checked.err);
  if (!checked.out) throw new Error(`the checker ended with ${checked.code}`);
  const verdict = JSON.parse(checked.out) as { ok: boolean; lost: number; doubled: number; wrong: object };
  save(`${long ? "long" : "rounds"}-${turns}`, { turns, software: "redis 7.4, nothing on disk", asked_for: rounds, recovered: deaths.length, ...(refused ? { refused } : {}), rounds: deaths, verdict });
  console.table(deaths.map(({ took: _, ...d }) => d));
  await kept.stop();
  const right = refused ? !verdict.lost && !verdict.doubled && !Object.keys(verdict.wrong).length : verdict.ok;
  code = right && !early ? 0 : 1;
} catch (error) {
  console.error(error);
} finally {
  await cloud.close();
}
process.exit(code);
