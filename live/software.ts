/**
 * The same test for one kind of server after the other, each as its image comes: four clients with a connection each
 * have numbers counted up, and the machine is lost three times under them. Every answer has to be the next number, on
 * the connection that was there from the start.
 *
 * Servers that put the time or a random number into their answers need `cover`: such an answer waits for a point. Those
 * that do so only while a client logs in need it for the first few answers.
 *
 *   tsx live/software.ts [NAME ...]
 */
import { execFileSync } from "node:child_process";
import type { Cover } from "@twincut/keeper";
import { Cloud, DEATHS, MIB, save, sleep, Watched } from "./cloud.js";

interface Kind {
  readonly software: string;
  readonly image: string;
  readonly speaks: "redis" | "redis_tls" | "memcached" | "postgres" | "mysql" | "mongo" | "http";
  readonly port: number;
  readonly command: string[];
  readonly env?: Record<string, string>;
  readonly memory?: number;
  readonly cover?: Cover;
  /** What is in its answers that no copy could say again. */
  readonly because?: string;
}

// The connection that asks for the last word is silent for the whole test, and Node would hang up on it after five seconds.
const shop = `
  const { randomUUID } = require("node:crypto"), counts = new Map();
  const shop = require("node:http").createServer((q, r) => {
    const n = (counts.get(q.url) ?? 0) + (q.method === "POST" ? 1 : 0); counts.set(q.url, n);
    r.end(JSON.stringify({ n, id: randomUUID(), at: Date.now() }));
  });
  shop.keepAliveTimeout = 0;
  shop.listen(8080);`;
const tls = `cd /tmp && echo "$PAIR" >pair && exec redis-server --save "" --port 0 --tls-port 6379 --tls-cert-file pair --tls-key-file pair --tls-ca-cert-file pair --tls-auth-clients no --protected-mode no`;
/** A key for this run, and a certificate that nobody believes. */
const pair = () => execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "-", "-out", "-", "-days", "9", "-subj", "/CN=redis"], { stdio: ["ignore", "pipe", "ignore"] }).toString();

/** In Virtax 0.1.29 a machine begins with nothing in /run. This image has a directory there, and ends without it. */
const mariadb = "mkdir -p /run/mysqld && chown mysql:mysql /run/mysqld && exec docker-entrypoint.sh mariadbd";

const KINDS: Record<string, Kind> = {
  redis: { software: "Redis 7.4", image: "redis:7.4-alpine", speaks: "redis", port: 6379, command: ["--", "redis-server", "--save", "", "--protected-mode", "no"] },
  valkey: { software: "Valkey 8", image: "valkey/valkey:8-alpine", speaks: "redis", port: 6379, command: ["--", "valkey-server", "--save", "", "--protected-mode", "no"] },
  "redis-tls": { software: "Redis 7.4 over TLS", image: "redis:7.4-alpine", speaks: "redis_tls", port: 6379, command: ["sh", "-c", tls], env: { PAIR: pair() }, cover: { port: 6379, opening: 4 }, because: "TLS begins with random numbers" },
  memcached: { software: "memcached 1.6, four threads", image: "memcached:1.6-alpine", speaks: "memcached", port: 11211, command: ["--", "memcached", "-t", "4"] },
  postgres: { software: "Postgres 17, with a password", image: "postgres:17-alpine", speaks: "postgres", port: 5432, command: [], env: { POSTGRES_PASSWORD: "secret" }, memory: 512, cover: { port: 5432 }, because: "gen_random_uuid() and clock_timestamp() in each answer, random numbers in the login" },
  mariadb: { software: "MariaDB 11", image: "mariadb:11", speaks: "mysql", port: 3306, command: ["sh", "-c", mariadb], env: { MARIADB_ALLOW_EMPTY_ROOT_PASSWORD: "1", MARIADB_DATABASE: "test" }, memory: 1024, cover: { port: 3306, opening: 3 }, because: "random numbers in the login" },
  mysql: { software: "MySQL 8.4", image: "mysql:8.4", speaks: "mysql", port: 3306, command: [], env: { MYSQL_ALLOW_EMPTY_PASSWORD: "1", MYSQL_DATABASE: "test" }, memory: 1024, cover: { port: 3306, opening: 3 }, because: "random numbers in the login" },
  mongo: { software: "MongoDB 7", image: "mongo:7", speaks: "mongo", port: 27017, command: [], memory: 1024 },
  node: { software: "Node.js 22, an HTTP server", image: "node:22-alpine", speaks: "http", port: 8080, command: ["node", "-e", shop], cover: { port: 8080 }, because: "randomUUID() and Date.now() in each answer" },
};

const wanted = process.argv.slice(2).filter((n) => n in KINDS);
const results: Record<string, unknown>[] = [];
const cloud = await Cloud.open("software");
let code = 0;
try {
  const people = await cloud.machine("people", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 512 * MIB });
  await cloud.put(people, { "/counts.py": "../proof/counts.py" });
  for (const name of wanted.length > 0 ? wanted : Object.keys(KINDS)) {
    const { image, speaks, port, command, env, memory = 256, cover, software, because } = KINDS[name]!;
    console.log(`=== ${software}`);
    const result: Record<string, unknown> = { name, software, image, ...(cover ? { cover, because } : {}) };
    let kept: Watched | undefined;
    try {
      const machine = await cloud.machine(name, `docker.io/${image.includes("/") ? "" : "library/"}${image}`, command, { memory: memory * MIB, ...(env ? { env } : {}) });
      const said = cloud.listen(machine);
      const at = machine.devices.find((d) => d.kind === "net")!.ip;
      const speak = (to: string, flags: string) => `PASSWORD=${env?.["POSTGRES_PASSWORD"] ?? ""} python3 /counts.py ${speaks} ${to}:${port} ${flags}`;
      const up = await cloud.sh(people, speak(at, "--wait 120"), 150);
      if (up.code !== 0) {
        const { phase, ended } = await cloud.current(name);
        console.log(`${name} is ${phase}`, ended ?? "", said.slice(-60).join("\n"));
        throw new Error(`it does not answer: ${up.err.slice(-600)}`);
      }
      kept = await Watched.keep(cloud, name, { ports: [port], ...(cover ? { cover: [cover] } : {}) }, { every: 4000, keep: 3 });
      const load = cloud.sh(people, speak(kept.address, "--clients 4 --seconds 30 --rate 100"), 240);
      load.catch(() => undefined);
      const back: { how: string; back_ms: number; fed_again: number; compared: number }[] = [];
      await sleep(3000);
      for (const how of DEATHS.slice(0, 3)) {
        await sleep(1000 + Math.random() * 3000);
        const now = Date.now();
        await cloud.lose(name, how);
        const { at: then, recovery } = await kept.next("recovered", now);
        back.push({ how, back_ms: then - now, fed_again: recovery.gate.fed_again, compared: recovery.gate.compared });
        await kept.next("point", then);
      }
      const { out, err } = await load;
      const told = JSON.parse(out || `{"broken":[${JSON.stringify(err.slice(-600))}]}`) as { broken: string[]; wrong: unknown[]; there: boolean };
      Object.assign(result, { losses: back, ...told, ok: told.broken.length === 0 && told.wrong.length === 0 && told.there && back.length === 3 });
    } catch (error) {
      const why = kept?.events.findLast((e) => e.what === "given-up" || e.what === "refused");
      Object.assign(result, { ok: false, why: why && "why" in why ? why.why : String(error).slice(0, 900) });
    }
    if (!result["ok"]) code = 1;
    console.log(JSON.stringify(result));
    results.push(result);
    await kept?.stop().catch((error: unknown) => console.log(`cleaning up: ${String(error)}`));
    await cloud.drop(name);
  }
  save("software", { losses_each: 3, clients: 4, results });
  console.table(results.map(({ software, ok, answers, longest_wait_s, why }) => ({ software, ok, answers, longest_wait_s, why })));
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  await cloud.close();
}
process.exit(code);
