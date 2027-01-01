/**
 * What the gate costs: redis-benchmark from another machine, straight to Redis and through the gate. Each way is
 * measured once in every round, with new machines, and the middle one of its rounds counts.
 *
 *   tsx live/speed.ts [ROUNDS]
 */
import os from "node:os";
import { Cloud, save, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 3);
const cloud = await Cloud.open("speed");
type Figures = { requests_per_second: number; p50_ms: number; p99_ms: number };
const measured = new Map<string, { way: string; connections: number; pipeline: number; rounds: Figures[] }>();
let code = 0;
try {
  const redis = ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"];
  const image = "docker.io/library/redis:7.4-alpine";
  const people = await cloud.machine("people", image, ["sleep", "infinity"]);
  const measure = async (way: string, address: string) => {
    await cloud.sh(people, `until redis-cli -h ${address} ping; do sleep 0.1; done`, 60);
    for (const [connections, pipeline] of [[1, 1], [8, 1], [50, 1], [8, 16]] as const) {
      // A run first that does not count, so that every way starts warm.
      const { out, err } = await cloud.sh(people, `for n in 2000 20000; do redis-benchmark -h ${address} -c ${connections} -P ${pipeline} -n $n -t incr --csv | tail -1; done`, 300);
      const [, rps, , , p50, , p99] = (out.trim().split("\n").at(-1) ?? "").split(",").map((x) => Number(x.replaceAll('"', "")));
      if (!rps) throw new Error(`no figures: ${out}${err}`);
      const key = `${way} ${connections} ${pipeline}`;
      const row = measured.get(key) ?? { way, connections, pipeline, rounds: [] };
      row.rounds.push({ requests_per_second: rps, p50_ms: p50 ?? NaN, p99_ms: p99 ?? NaN });
      measured.set(key, row);
    }
  };
  for (let round = 1; round <= rounds; round++) {
    const name = `plain-${round}`;
    const plain = await cloud.machine(name, image, redis);
    const net = plain.devices.find((d) => d.kind === "net");
    await measure("direct", net?.kind === "net" ? net.ip : "");
    await cloud.lose(name, "removed");
    for (const way of [{ turns: "strict" }, { turns: "queued" }, { turns: "free" }, { turns: "strict", sync: true }] as const) {
      const label = `${way.turns}${"sync" in way ? "-sync" : ""}`;
      const name = `${label}-${round}`;
      await cloud.machine(name, image, redis);
      const kept = await Watched.keep(cloud, name, { ports: [6379], ...way }, { every: 5000, keep: 2 });
      await measure(label, kept.address);
      await kept.stop();
      await cloud.lose(name, "removed");
    }
  }
  const middle = (all: Figures[]) => [...all].sort((a, b) => a.requests_per_second - b.requests_per_second)[all.length >> 1] as Figures;
  const rows = [...measured.values()].map(({ rounds: all, ...of }) => ({ ...of, ...middle(all), rounds: all.map((f) => f.requests_per_second) }));
  console.table(rows);
  save("speed", { machine: "one CPU each, all on one worker", worker: `${os.cpus().length} x ${os.cpus()[0]?.model}`, rows });
} catch (error) {
  console.error(error);
  save("speed", {}, error);
  code = 1;
} finally {
  await cloud.close();
}
process.exit(code);
