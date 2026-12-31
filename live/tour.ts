/**
 * Four short scenes on a live cluster, to watch or to record. Each line says when it happened and who
 * said it, and all of them are kept in evidence/live/tour.json.
 *
 *   tsx live/tour.ts [counting | transaction | mistake]
 */
import type { NetState, OciMachine } from "virtax";
import type { KeeperEvent } from "@twincut/keeper";
import { Cloud, MIB, save, sleep, Watched, type Death } from "./cloud.js";

const REDIS = "docker.io/library/redis:7.4-alpine";
const POSTGRES = "docker.io/library/postgres:17-alpine";

interface Line {
  readonly at: number;
  readonly who: string;
  readonly text: string;
}
const scenes: { name: string; lines: Line[] }[] = [];
const say = (who: string, text: string, at = Date.now()): void => {
  const scene = scenes.at(-1);
  if (!scene) throw new Error("no scene has begun");
  scene.lines.push({ at, who, text });
  console.log(`${new Date(at).toISOString().slice(14, 23)}  ${who.padEnd(9)} ${text}`);
};
const scene = (name: string): void => {
  scenes.push({ name, lines: [] });
  console.log(`\n=== ${name}`);
};
const keeper = (e: KeeperEvent): void => {
  if (e.what === "lost") say("keeper", `LOST: ${e.why}`, e.at);
  if (e.what === "cut") say("keeper", `TAKEN OUT: ${e.why}`, e.at);
  if (e.what === "refused") say("keeper", `REFUSED ${e.point}: ${e.why}`, e.at);
  if (e.what === "point") say("keeper", `point ${e.point}`, e.at);
  if (e.what === "recovered") {
    const { point, age, gate } = e.recovery;
    say("keeper", `BACK from ${point}, ${(age / 1000).toFixed(1)} s old: ${gate.fed_again} bytes fed again, ${gate.compared} compared, away for ${gate.down_ms} ms`, e.at);
  }
};

/** One connection that asks for the next number again and again, and never connects a second time. */
const COUNTER = `
import socket, sys, time
s = socket.create_connection((sys.argv[1], 6379))
while True:
    s.sendall(b"INCR orders\\r\\n"); a = s.recv(64)
    if not a: print("the connection broke", flush=True); break
    print(a.decode().strip()[1:], flush=True); time.sleep(.05)
`;

/** Passes on what a command in a machine says, line by line. */
async function follow(cloud: Cloud, machine: OciMachine, who: string, command: string[], signal: AbortSignal, seen: (line: string) => void = () => undefined): Promise<void> {
  const process = await cloud.client.machine.spawn(machine, command, { signal });
  let rest = "";
  for await (const bytes of process.output) {
    const lines = (rest + Buffer.from(bytes).toString()).split("\n");
    rest = lines.pop() ?? "";
    for (const line of lines) {
      say(who, line);
      seen(line);
    }
  }
}

async function counting(cloud: Cloud): Promise<void> {
  scene("a counter in Redis, one connection, and three ways to lose the machine");
  await cloud.machine("redis", REDIS, ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no", "--enable-debug-command", "yes"]);
  const people = await cloud.machine("people", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"]);
  await cloud.client.machine.fs.write(people, "/counter.py", COUNTER);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3 }, keeper);
  const over = new AbortController();
  const told: number[] = [];
  const client = follow(cloud, people, "client", ["python3", "-u", "/counter.py", kept.address], over.signal, (line) => told.push(Number(line)));
  client.catch(() => undefined);
  await sleep(6000);
  const words: Record<Death, string> = {
    "kernel panic": "echo c > /proc/sysrq-trigger",
    "hypervisor killed": "kill -9 (the process that runs the machine)",
    removed: "the machine is stopped by force and removed",
    reset: "echo b > /proc/sysrq-trigger",
  };
  for (const how of ["kernel panic", "hypervisor killed", "removed"] as const) {
    const at = Date.now();
    say("operator", words[how]);
    await cloud.lose("redis", how);
    await kept.next("recovered", at);
    await kept.next("point", at);
    await sleep(3000);
  }

  scene("a request that kills Redis, and its copy too");
  await sleep(1500);
  const at = Date.now();
  say("stranger", "DEBUG SEGFAULT");
  const crash = `import socket,sys\ns=socket.create_connection((sys.argv[1],6379)); s.sendall(b"DEBUG SEGFAULT\\r\\n")\ntry: print(s.recv(99))\nexcept OSError as e: print(e.strerror)`;
  void follow(cloud, people, "stranger", ["python3", "-u", "-c", crash, kept.address], over.signal).catch(() => undefined);
  const cut = await kept.next("cut", at);
  await kept.next("recovered", cut.at);
  await sleep(4000);
  over.abort();
  const gaps = told.filter((n, i) => n !== i + 1).length;
  say("client", `${told.length} numbers on one connection, ${gaps} missing or given twice`);
  await kept.stop();
  if (gaps || told.length < 100) throw new Error("the counter was told something wrong");
}

async function transaction(cloud: Cloud): Promise<void> {
  scene("a transaction in Postgres, open while its machine dies");
  const machine = await cloud.machine("postgres", POSTGRES, ["--", "postgres", "-c", "shared_buffers=64MB"], { memory: 512 * MIB, env: { POSTGRES_HOST_AUTH_METHOD: "trust" } });
  const people = await cloud.machine("psql", POSTGRES, ["sleep", "infinity"]);
  // It starts twice before it is ready, so it is kept only from then on.
  const { ip } = machine.devices.find((d): d is NetState => d.kind === "net")!;
  for (let tries = 0; (await cloud.sh(people, `psql -h ${ip} -U postgres -c "select 1"`)).code !== 0; tries++) {
    if (tries > 120) throw new Error("postgres did not come up");
    await sleep(500);
  }
  const kept = await Watched.keep(cloud, "postgres", { ports: [5432], excuse: ["postgres-key"] }, { every: 4000, keep: 3 }, keeper);
  const over = new AbortController();
  await cloud.sh(people, "mkfifo /ask; sh -c 'sleep 100000 >/ask' >/dev/null 2>&1 &");
  const answers: string[] = [];
  void follow(cloud, people, "psql", ["sh", "-c", `exec psql -h ${kept.address} -U postgres -At </ask 2>&1`], over.signal, (line) => answers.push(line)).catch(() => undefined);
  const ask = async (sql: string) => {
    const before = answers.length;
    say("operator", sql);
    await cloud.sh(people, `echo "${sql}" >/ask`);
    for (let tries = 0; answers.length === before && tries < 400; tries++) await sleep(25);
    await sleep(700);
  };
  await ask("begin;");
  await ask("create temp table cart (item text, price int);");
  await ask("insert into cart values ('book', 12), ('lamp', 30);");
  const at = Date.now();
  await kept.next("point", at);
  await ask("insert into cart values ('chair', 58);");
  const died = Date.now();
  say("operator", "echo c > /proc/sysrq-trigger");
  await cloud.lose("postgres", "kernel panic");
  await kept.next("recovered", died);
  await sleep(700);
  await ask("select count(*), sum(price) from cart;");
  await ask("commit;");
  over.abort();
  await kept.stop();
  if (!answers.includes("3|100") || answers.at(-1) !== "COMMIT") throw new Error(`psql was told ${JSON.stringify(answers)}`);
}

async function mistake(cloud: Cloud): Promise<void> {
  scene("FLUSHALL, and back to right before it");
  await cloud.machine("shop", REDIS, ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("shell", REDIS, ["sleep", "infinity"]);
  const kept = await Watched.keep(cloud, "shop", { ports: [6379] }, { every: 4000, keep: 3 }, keeper);
  const redis = async (command: string) => {
    say("operator", `redis-cli ${command}`);
    const { out } = await cloud.sh(people, `redis-cli -h ${kept.address} ${command} 2>&1`);
    say("redis", out.trim());
    await sleep(900);
    return out.trim();
  };
  await cloud.sh(people, `seq 1 2000 | sed "s/.*/SET customer:& &/" | redis-cli -h ${kept.address} >/dev/null`);
  await kept.next("point", Date.now());
  await cloud.sh(people, `seq 2001 3000 | sed "s/.*/SET customer:& &/" | redis-cli -h ${kept.address} >/dev/null`);
  await redis("DBSIZE");
  await redis("FLUSHALL");
  await redis("DBSIZE");
  say("operator", "twincut rewind shop --before FLUSHALL");
  if (!(await kept.rewind("FLUSHALL"))) throw new Error("it did not go back");
  await sleep(700);
  const back = await redis("DBSIZE");
  await kept.stop();
  if (back !== "3000") throw new Error(`${back} keys came back`);
}

let code = 0;
const only = process.argv[2];
for (const play of [counting, transaction, mistake].filter((play) => !only || play.name === only)) {
  const cloud = await Cloud.open("tour");
  try {
    await play(cloud);
  } catch (error) {
    console.error(error);
    code = 1;
  } finally {
    await cloud.close();
  }
}
if (!only) save("tour", { scenes });
process.exit(code);
