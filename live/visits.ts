/**
 * Hundreds of connections a second that live for one request each, as plain HTTP clients make them. A door counts its
 * visitors in memory and gives each the next number, and its machine dies again and again. Nobody may find the door
 * closed, and no number may be given twice or to somebody whom the door does not remember.
 *
 *   tsx live/visits.ts [ROUNDS] [VISITS PER SECOND]
 */
import { Cloud, DEATHS, History, MIB, save, sleep, tooMuch, Watched } from "./cloud.js";

type Visit = [who: string, number: number, asked: number, told: number];
interface Told {
  readonly told: Visit[];
  readonly broken: [who: string, why: string, asked: number, told: number][];
  readonly seconds: number;
  readonly list: string[];
}

const rounds = Number(process.argv[2] ?? 8);
const rate = Number(process.argv[3] ?? 300);
const visitors = 60;
/** In seconds. Whoever comes while the machine is away waits for the next one. */
const limit = 6;
const about = { longest_wait_limit_s: limit, software: "node 22, a counter in memory", visitors, visits_per_second_asked: rate, asked_for: rounds };
const cloud = await Cloud.open("visits");
const deaths: (Record<string, unknown> & { refused_first: number })[] = [];
let code = 1;
try {
  const image = "docker.io/library/node:22-alpine";
  const door = await cloud.machine("door", image, ["sh", "-c", "until [ -e /ready ]; do sleep 0.1; done; exec node /door.mjs"], { memory: 512 * MIB });
  await cloud.put(door, { "/door.mjs": "./shop/door.mjs" });
  await cloud.sh(door, "touch /ready");
  const people = await cloud.machine("visitors", image, ["sleep", "infinity"], { memory: 1024 * MIB });
  await cloud.put(people, { "/visitors.mjs": "./shop/visitors.mjs" });

  const kept = await Watched.keep(cloud, "door", { ports: [8080], excuse: ["http-date"] }, { every: 2000, keep: 3 });
  const load = cloud.sh(people, `node /visitors.mjs ${kept.address}:8080 ${visitors} ${rate} /done >/told.json`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(3000);
  for (let i = 0; i < rounds; i++) {
    const how = DEATHS[i % DEATHS.length]!;
    await sleep(3000 + Math.random() * 4000);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how}`);
    await cloud.lose("door", how);
    const { recovery, at: back } = await kept.next("recovered", at);
    deaths.push({ how, why: recovery.why, back_ms: back - at, point_age_ms: recovery.age, refused_first: kept.refused(at), ...recovery.gate });
    await kept.next("point", back);
  }
  if (over) throw new Error("the visitors were gone before the last loss");
  await cloud.sh(people, "touch /done");
  const { err } = await load;
  if (err) throw new Error(`the visitors ended early: ${err}`);
  const { told, broken, seconds, list } = JSON.parse(await cloud.client.machine.fs.readText(people, "/told.json")) as Told;

  const numbers = new Set(told.map(([, n]) => n));
  const verdict = {
    visits: told.length,
    visits_per_second: Math.round(told.length / seconds),
    counted: list.length,
    number_given_twice: told.length - numbers.size,
    number_of_somebody_else: told.filter(([who, n]) => list[n - 1] !== who).length,
    counted_and_not_told: list.length - numbers.size,
    door_closed: broken.length,
    longest_wait_ms: Math.round(Math.max(...told.map(([, , asked, at]) => at - asked))),
  };
  console.log(verdict, broken.slice(0, 3));
  console.table(deaths);
  const { number_given_twice, number_of_somebody_else, counted_and_not_told, door_closed, longest_wait_ms } = verdict;
  const wrong =
    told.length === 0 || number_given_twice + number_of_somebody_else + counted_and_not_told + door_closed > 0
      ? "a visitor was told something else than what the door remembers"
      : tooMuch({ turns: "strict", refused: deaths.reduce((n, d) => n + d.refused_first, 0), longest: longest_wait_ms / 1000, limit });
  save("visits", { ...about, rounds: deaths, verdict, history: History.of("visits 1", { told, broken, seconds, list }) }, wrong);
  await kept.stop();
  code = wrong ? 1 : 0;
} catch (error) {
  console.error(error);
  save("visits", { ...about, rounds: deaths, history: { none: "the visitors only say at their end what they were told" } }, error);
} finally {
  await cloud.close();
}
process.exit(code);
