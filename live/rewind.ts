/**
 * Somebody deletes everything. The machine goes back to right before that request: later than any
 * point, and with every write that came before it.
 *
 *   tsx live/rewind.ts
 */
import { Cloud, save, sleep, Watched } from "./cloud.js";

const cloud = await Cloud.open("rewind");
let code = 1;
try {
  const image = "docker.io/library/redis:7.4-alpine";
  await cloud.machine("redis", image, ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("people", image, ["sleep", "infinity"]);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 5000, keep: 3 });
  const redis = async (command: string) => (await cloud.sh(people, `redis-cli -h ${kept.address} ${command} 2>&1`)).out.trim();
  const fill = (from: number, to: number) => cloud.sh(people, `seq ${from} ${to} | sed "s/.*/SET key:& &/" | redis-cli -h ${kept.address} >/dev/null`);

  await fill(1, 2000);
  await kept.next("point", Date.now());
  // These are in no point yet.
  await fill(2001, 3000);
  const before = await redis("dbsize");
  const point = kept.events.filter((e) => e.what === "point").at(-1)!;
  await redis("flushall");
  await redis("set after 1");
  const after = await redis("dbsize");
  console.log(`${before} keys, then flushall, then ${after}`);
  await sleep(500);
  const at = Date.now();
  if (!(await kept.rewind("flushall"))) throw new Error("it did not go back");
  const back = await kept.next("recovered", at);
  const verdict = { keys_before: Number(before), keys_after_flushall: Number(after), keys_after_rewind: Number(await redis("dbsize")), last_key: await redis("get key:3000"), written_after_flushall: await redis("exists after"), took_ms: back.at - at, newest_point: point.point, came_back_from: back.recovery.point };
  console.log(verdict);
  const right = before === "3000" && after === "1" && verdict.keys_after_rewind === 3000 && verdict.last_key === "3000" && verdict.written_after_flushall === "0";
  save("rewind", { software: "redis 7.4, nothing on disk", verdict }, right ? undefined : "it is not what it was before the request");
  await kept.stop();
  code = right ? 0 : 1;
} catch (error) {
  console.error(error);
  save("rewind", {}, error);
} finally {
  await cloud.close();
}
process.exit(code);
