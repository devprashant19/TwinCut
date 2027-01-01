/**
 * Redis with nothing on disk, and eight clients that ask without a pause. Among tens of thousands of requests somebody
 * sets one key to a wrong value. The machine is shown as it was right before that, and the request is found by a check
 * that only knows what is wrong now. Meanwhile the machine that everybody uses goes on.
 *
 * In the end the machine itself goes back to right before the last of them.
 *
 *   tsx live/past.ts [ROUNDS] [HOW MANY MACHINES LOOK AT ONCE]
 */
import type { OciMachine } from "virtax";
import { Past, type Looked } from "@twincut/keeper";
import { Cloud, MIB, PROOF, save, sleep, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 5);
const beside = Number(process.argv[3] ?? 3);
const cloud = await Cloud.open("past");
const ip = (m: OciMachine) => m.devices.find((d) => d.kind === "net")!.ip;
const found: { place: number }[] = [];
let code = 1;
try {
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["python3", "-m", "http.server", "8000"], { memory: 1024 * MIB });
  const other = await cloud.machine("other", "docker.io/library/redis:7.4-alpine", ["sleep", "infinity"]);
  await cloud.put(people, PROOF);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 5000, keep: 3, history: 60_000 });
  const ask = async (...words: string[]) => (await cloud.sh(other, `redis-cli -h ${kept.address} ${words.join(" ")}`)).out.trim();
  const inside = async (machine: OciMachine, command: string) => (await cloud.sh(machine, command, 20)).out.trim();

  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 7200 --stop /done --rate 150 --grace 60 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(5000);

  let past!: Past;
  for (let i = 1; i <= rounds; i++) {
    const key = `limit:${i}`;
    await ask("set", key, "100");
    await sleep(1000 + Math.random() * 8000);
    const marks = Number(await ask("incr", "marks"));
    // Nobody notices this one.
    await ask("set", key, "0");
    await sleep(1000 + Math.random() * 8000);
    await ask("incr", "marks");
    console.log(`--- ${i} of ${rounds}`);
    const began = performance.now();
    past = await Past.of(cloud.client, "redis");
    {
      const scene = await past.open({ before: `${key}\r\n$1\r\n0` });
      const get = async (k: string) => inside(scene.machine, `redis-cli get ${k}`);
      const reach = (to: string) => `wget -q -T 2 -O /dev/null http://${to}:8000/ && echo yes || echo no`;
      const live = await cloud.current("redis");
      const seen = {
        there: { [key]: await get(key), marks: Number(await get("marks")) },
        live: { [key]: await ask("get", key), marks: Number(await ask("get", "marks")) },
        reaches_others: await inside(scene.machine, reach(ip(people))),
        the_live_one_does: await inside(live, reach(ip(people))),
        next: scene.next?.text,
        ...scene.played,
        took: scene.took,
      };
      await scene.close();
      console.log(JSON.stringify(seen));
      const right = seen.there[key] === "100" && seen.there.marks === marks && seen.live[key] === "0" && seen.live.marks === marks + 1 && seen.reaches_others === "no" && seen.the_live_one_does === "yes";
      if (!right) throw new Error("the scene is not what the machine was");

      const looked: Looked[] = [];
      const from = performance.now();
      const { culprit, inputs, looks } = await past.bisect(async ({ machine }) => (await inside(machine, `redis-cli get ${key}`)) !== "0", { beside, tell: (l) => looked.push(l) });
      const took = Math.round(performance.now() - from);
      const it = culprit.text.includes(key) && culprit.text.endsWith("$1\\r\\n0\\r\\n");
      console.log(`${it ? "found" : "NOT THE ONE"}: ${culprit.text}, one of ${inputs}, with ${looks} machines in ${took} ms`);
      const round = { inputs, looks, took_ms: took, right: it, each_ms: looked.map((l) => l.took), scene: { ...seen.took, connections: seen.connections, fed_again: seen.fed_again, compared: seen.compared, replay_ms: seen.replay_ms }, place: culprit.place };
      found.push(round);
      if (!it) throw new Error("another request was blamed");
    }
    // The last one is needed for longer.
    if (i < rounds) await past.close();
    console.log(`round ${i}: ${Math.round(performance.now() - began)} ms`);
  }
  if (over) throw new Error("the clients were done before the last round");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);
  const [scenes, networks] = [await cloud.client.machine.list({ labels: { "twincut-scene": "redis" } }), await cloud.client.network.list({ labels: { "twincut-scene": "redis" } })];

  const last = found.at(-1)!;
  await ask("set", "after", "1");
  const back = (await kept.rewind({ place: last.place })) && { [`limit:${rounds}`]: await ask("get", `limit:${rounds}`), after: await ask("exists", "after") };
  await past.close();
  console.log("the machine itself went back:", back);
  const right = back && back[`limit:${rounds}`] === "100" && back.after === "0";
  const fine = verdict.ok && right && scenes.length + networks.length === 0;
  save("past", { software: "redis 7.4, nothing on disk", beside, answers_per_second: (JSON.parse(said.out) as { per_second: number }).per_second, rounds: found, left_behind: scenes.length + networks.length, went_back: back, lost: kept.events.filter((e) => e.what === "lost").length - 1, verdict, history }, fine ? undefined : "not everything was as it should be");
  await kept.stop();
  code = fine ? 0 : 1;
} catch (error) {
  console.error(error);
  save("past", { rounds: found, ...(await cloud.remains()) }, error);
} finally {
  await cloud.close();
}
process.exit(code);
