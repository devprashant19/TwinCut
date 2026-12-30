/**
 * What the gate costs: redis-benchmark from another machine, straight to Redis and through the gate.
 *
 *   tsx live/speed.ts
 */
import { Cloud, save, Watched } from "./cloud.js";

const cloud = await Cloud.open("speed");
const rows: { way: string; connections: number; pipeline: number; requests_per_second: number; p50_ms: number; p99_ms: number }[] = [];
let code = 0;
try {
  const redis = ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"];
  const image = "docker.io/library/redis:7.4-alpine";
  const people = await cloud.machine("people", image, ["sleep", "infinity"]);
  const measure = async (way: string, address: string) => {
    await cloud.sh(people, `until redis-cli -h ${address} ping; do sleep 0.1; done`, 60);
    for (const [connections, pipeline] of [[1, 1], [8, 1], [50, 1], [8, 16]] as const) {
      // A run first that does not count, so that every way starts warm.
      const { out, err } = await cloud.sh(people, `for n in 5000 40000; do redis-benchmark -h ${address} -c ${connections} -P ${pipeline} -n $n -t incr --csv | tail -1; done`, 300);
      const [, rps, , , p50, , p99] = (out.trim().split("\n").at(-1) ?? "").split(",").map((x) => Number(x.replaceAll('"', "")));
      if (!rps) throw new Error(`no figures: ${out}${err}`);
      rows.push({ way, connections, pipeline, requests_per_second: rps, p50_ms: p50 ?? NaN, p99_ms: p99 ?? NaN });
    }
  };
  const plain = await cloud.machine("plain", image, redis);
  const net = plain.devices.find((d) => d.kind === "net");
  await measure("direct", net?.kind === "net" ? net.ip : "");
  for (const way of [{ turns: "strict" }, { turns: "free" }, { turns: "strict", sync: true }] as const) {
    const name = `redis-${way.turns}${"sync" in way ? "-sync" : ""}`;
    await cloud.machine(name, image, redis);
    const kept = await Watched.keep(cloud, name, { ports: [6379], ...way }, { every: 5000, keep: 2 });
    await measure(name.replace("redis-", ""), kept.address);
    await kept.stop();
  }
  console.table(rows);
  save("speed", { machine: "one CPU each, all on one worker", rows });
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  await cloud.close();
}
process.exit(code);
