/**
 * Redis is in use, and nothing stands in front of it. Then a gate steps in at its address, and every connection that is
 * open stays so: the clients were never told of a gate, and never connect again. After that the machine dies again and
 * again. What the clients were told is checked from the first answer on, which the machine gave them itself. In the end
 * the gate is taken away, and the machine has its address back.
 *
 *   tsx live/step-in.ts [ROUNDS] [strict|queued] [mirror]
 */
import { netOf, type KeeperEvent } from "@twincut/keeper";
import { Cloud, DEATHS, MIB, PROOF, save, sleep, tooMuch, Watched, type Death } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 6);
const turns = process.argv.includes("queued") ? "queued" : "strict";
const mirror = process.argv.includes("mirror");
// In seconds. So far nobody waited longer than 1.9.
const limit = 6;
const about = { turns, mirror, every_ms: 4000, software: "redis 7.4, nothing on disk", asked_for: rounds, longest_wait_limit_s: limit };
const file = `step-in${turns === "queued" ? "-queued" : ""}${mirror ? "-mirror" : ""}`;

/** One more client, that asks all the time. It says how long it waited for the slowest answer, and for one in between. */
const WATCH = `
import os, socket, sys, time
s = socket.create_connection((sys.argv[1], 6379)); s.settimeout(60); waits = []; n = 0
while not os.path.exists("/stepped"):
    at = time.time(); s.sendall(b"INCR watched\\r\\n"); a = s.recv(99); n += 1; assert a == b":%d\\r\\n" % n, (a, n); waits.append(time.time() - at); time.sleep(.002)
waits.sort(); print(len(waits), round(waits[-1] * 1000), round(waits[len(waits) // 2] * 1000, 2))
`;
/** One that connects anew, at the end. */
const ASK = `
import socket, sys
s = socket.create_connection((sys.argv[1], 6379), 10); s.sendall(b"GET total\\r\\n"); print(s.recv(99).split(b"\\r\\n")[1].decode())
`;

const cloud = await Cloud.open("step-in");
const deaths: { how: Death; refused_first: number; [figure: string]: unknown }[] = [];
let stepped: Extract<KeeperEvent, { what: "stepped-in" }> | undefined;
let more = {};
let code = 1;
try {
  const redis = await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const address = netOf(redis).ip;
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB });
  await cloud.put(people, PROOF);
  for (const [path, text] of [["/watch.py", WATCH], ["/ask.py", ASK]] as const) await cloud.client.machine.fs.write(people, path, text);

  const load = cloud.sh(people, `python3 -u /clients.py ${address}:6379 --clients 8 --seconds 3600 --stop /done --rate 150 --grace 60 --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  const watch = cloud.sh(people, `python3 -u /watch.py ${address}`);
  watch.catch(() => undefined);
  await sleep(5000);

  const kept = await Watched.keep(cloud, "redis", { ports: [6379], turns, mirror, inPlace: true }, { every: 4000, keep: 3 });
  stepped = await kept.next("stepped-in", 0);
  await sleep(1000);
  await cloud.sh(people, "touch /stepped");
  const watched = await watch;
  if (watched.code !== 0) throw new Error(`the one that asked all the time: ${watched.err}`);
  const [answers, longest, middle] = watched.out.trim().split(" ").map(Number);
  more = { stepped_in: { met: stepped.met, passing: stepped.passing, called: stepped.called.length, pause_ms: stepped.pause, took: stepped.took, watched: { answers, longest_wait_ms: longest, half_within_ms: middle } } };
  console.log(JSON.stringify(more));
  if (kept.address !== address) throw new Error(`the gate is at ${kept.address}, not at ${address}`);
  if (netOf(await kept.machine()).ip === address) throw new Error("the machine has the same address as the gate");
  if (stepped.met !== 9) throw new Error(`${stepped.met} of 9 connections were met`);

  for (let i = 0; i < rounds; i++) {
    const how: Death = DEATHS[i % DEATHS.length]!;
    await sleep(1000 + Math.random() * 4000);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how}`);
    await cloud.lose("redis", how);
    const lost = await kept.next("lost", at);
    const back = await kept.next("recovered", at);
    deaths.push({ how, why: lost.why, noticed_ms: lost.at - at, back_ms: back.at - at, point_age_ms: back.recovery.age, refused_first: kept.refused(at), ...back.recovery.gate });
    await kept.next("point", back.at);
  }
  if (over) throw new Error("the clients were done before the last loss");
  await cloud.sh(people, "touch /done");
  const said = await load;
  console.log(said.out, said.err);
  const { verdict, history } = await cloud.judge(people);
  const ask = async () => {
    const { out, err } = await cloud.sh(people, `python3 /ask.py ${address}`, 20);
    if (!out.trim()) throw new Error(`nobody answers at ${address}: ${err}`);
    return Number(out);
  };
  const total = await ask();
  await kept.stop();
  const home = netOf(await cloud.current("redis")).ip;
  const afterwards = await ask();
  const back = home === address && afterwards === total;
  const why = !verdict.ok
    ? "the clients were told something wrong"
    : !back
      ? `the machine is at ${home} afterwards and says ${afterwards}, not at ${address} with ${total}`
      : tooMuch({ turns, refused: deaths.reduce((n, d) => n + d.refused_first, 0), longest: verdict.longest_wait_s, limit });
  save(file, { ...about, ...more, recovered: deaths.length, rounds: deaths, address_back: back, verdict, history }, why);
  console.table(deaths);
  code = why ? 1 : 0;
} catch (error) {
  console.error(error);
  save(file, { ...about, ...more, rounds: deaths, ...(await cloud.remains()) }, error);
} finally {
  await cloud.close();
}
process.exit(code);
