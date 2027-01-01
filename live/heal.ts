/**
 * Redis with nothing on disk, and eight clients that ask without a pause. Somebody gets a shell in the machine and gives
 * one key another value. No request shows it, and every point taken after that holds it too.
 *
 * An audit finds between which two points that was. Then the machine makes way for one from before it, which has heard
 * all that the clients said since. They stay connected, and their writes stay. In the last round a client reads the
 * changed value first: then it cannot be undone behind its back, and the machine has to go on as it is.
 *
 *   tsx live/heal.ts [ROUNDS] [standby]
 */
import { Keeper, Past, type Lived } from "@twincut/keeper";
import { Cloud, MIB, PROOF, save, sleep, tooMuch, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 4);
const standby = process.argv.includes("standby");
const file = standby ? "heal-standby" : "heal";
// In seconds. So far nobody waited longer than 1.4.
const limit = 6;
const about = { software: "redis 7.4, nothing on disk", longest_wait_limit_s: limit };
const cloud = await Cloud.open("heal");
const healed: object[] = [];
let code = 1;
/** All that is in there. The same operations leave the same bytes. */
const PRINT = "redis-cli --scan | sort | xargs -n 1 redis-cli dump | sha1sum | cut -c1-16";
try {
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB });
  const other = await cloud.machine("other", "docker.io/library/redis:7.4-alpine", ["sleep", "infinity"]);
  await cloud.put(people, PROOF);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3, history: 30_000, standby });
  const ask = async (...words: string[]) => (await cloud.sh(other, `redis-cli -h ${kept.address} ${words.join(" ")}`)).out.trim();
  const inside = async (command: string) => (await cloud.sh(await kept.machine(), command, 20)).out.trim();
  const worked = async () => Number(/total_commands_processed:(\d+)/.exec(await inside("redis-cli info stats"))?.[1]);

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 7200 --stop /done --rate 150 --grace 60 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  // Who wants something of the keeper at work is somebody else, as on a command line.
  const asks = await Keeper.resume(cloud.client, "redis");
  const audit = async () => {
    const lived: Lived[] = [];
    const began = performance.now();
    await asks.point();
    const past = await Past.of(cloud.client, "redis");
    try {
      const found = await past.audit(async ({ machine }) => (await cloud.sh(machine, PRINT, 60)).out.trim(), { tell: (one) => lived.push(one) });
      const took = Math.round(performance.now() - began);
      console.log(`${found.points} points, ${found.looks} looks, ${took} ms: ${JSON.stringify(found.changed ?? "nothing")}`);
      const first = lived.reduce((a, b) => (a.taken < b.taken ? a : b));
      return { ...found, took, looked: lived.map((one) => ({ taken: one.taken.getTime(), changed: one.print !== first.print, took_ms: one.took })) };
    } finally {
      await past.close();
    }
  };
  const change = async (key: string, during = false) => {
    await ask("set", key, "100");
    await sleep(5000 + Math.random() * 4000);
    const [before, at] = [await worked(), Date.now()];
    // By a shell in there. The gate sees nothing of it. A point may be taken at that very moment.
    await Promise.all([inside(`redis-cli set ${key} 1000000`), during && asks.point()]);
    return { before, at, done: Date.now() };
  };

  let [losses, refused] = [0, 0];
  for (let i = 1; i <= rounds; i++) {
    console.log(`--- ${i} of ${rounds}`);
    const key = `balance:${i}`;
    const { before, at, done } = await change(key, i % 2 === 1);
    await sleep(3000 + Math.random() * 7000);
    const { changed, points, looks, took, looked } = await audit();
    if (!changed || changed.clean.refused) throw new Error(`the change was not found: ${JSON.stringify(changed)}`);
    const { clean, since } = changed;
    const bracketed = clean.taken.getTime() <= done && since.taken.getTime() >= at;
    const requests = (await worked()) - before;
    const began = performance.now();
    await asks.heal(changed.from);
    const heal_ms = Math.round(performance.now() - began);
    const event = kept.events.findLast((e) => e.what === "healed");
    const now = await inside(`redis-cli get ${key}`);
    const again = await audit();
    // The next loss has to bring back what is right, too.
    if (i % 2 === 0) {
      const lostAt = Date.now();
      await cloud.lose("redis", "hypervisor killed");
      await kept.next("recovered", lostAt);
      losses++;
      refused += kept.refused(lostAt);
    }
    const later = await ask("get", key);
    const right = bracketed && now === "100" && later === "100" && !again.changed;
    // When each of them was taken, as seen from the change.
    const seen = looked.map(({ taken, ...rest }) => ({ since_change_ms: taken - at, ...rest })).sort((a, b) => a.since_change_ms - b.since_change_ms);
    const round = { points, looks, seen, audit_ms: took, between_ms: since.taken.getTime() - clean.taken.getTime(), requests_since: requests, heal_ms, pause_ms: event?.what === "healed" ? event.pause : -1, right };
    console.log(JSON.stringify({ ...round, now, later, bracketed, again: again.changed }));
    healed.push(round);
    if (!right) throw new Error("it is not as if that had never been done");
  }

  console.log("--- a client reads it first");
  await change("balance:told");
  const read = await ask("get", "balance:told");
  await sleep(2000);
  const machine = (await kept.machine()).id;
  const { changed } = await audit();
  const why = await asks.heal(changed!.from).then(() => "", (error: Error) => error.message);
  const told = { read, copies_refused: changed!.clean.refused, heal_refused: why, goes_on: (await kept.machine()).id === machine && (await ask("get", "balance:told")) === read };
  console.log(JSON.stringify(told));

  if (over) throw new Error("the clients were done before the last round");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);
  const left = async (label: string) => (await cloud.client.machine.list({ labels: { [label]: "redis" } })).length;
  const left_behind = (await left("twincut-scene")) + (standby ? 0 : await left("twincut-second"));
  const unasked = kept.events.filter((e) => e.what === "lost").length - losses;
  const fine = verdict.ok && read === "1000000" && !!told.copies_refused && !!told.heal_refused && told.goes_on && left_behind === 0 && unasked === 0;
  const wrong = fine ? tooMuch({ turns: "strict", refused, longest: verdict.longest_wait_s, limit }) : "not everything was as it should be";
  save(file, { ...about, answers_per_second: (JSON.parse(said.out) as { per_second: number }).per_second, rounds: healed, told, losses, refused_first: refused, unasked_losses: unasked, left_behind, verdict, history }, wrong);
  await kept.stop();
  code = wrong ? 1 : 0;
} catch (error) {
  console.error(error);
  save(file, { ...about, rounds: healed, ...(await cloud.remains()) }, error);
} finally {
  await cloud.close();
}
process.exit(code);
