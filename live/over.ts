/**
 * The gate and the machine are lost together, and the gate's disk is gone as well, so the points are all that is
 * left. The machine starts over from the newest one, at the addresses that both had. Only what came after that
 * point is gone.
 *
 *   tsx live/over.ts
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { removeMachine } from "@twincut/keeper";
import type { OciMachine } from "virtax";
import { Cloud, save, Watched } from "./cloud.js";

const ip = (machine: OciMachine) => machine.devices.find((d) => d.kind === "net")?.ip;
const cloud = await Cloud.open("over");
let code = 1;
try {
  const image = "docker.io/library/redis:7.4-alpine";
  await cloud.machine("redis", image, ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("people", image, ["sleep", "infinity"]);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 5000, keep: 3 });
  const door = kept.address;
  const redis = async (command: string) => (await cloud.sh(people, `redis-cli -h ${door} ${command} 2>&1`)).out.trim();
  const fill = (from: number, to: number) => cloud.sh(people, `seq ${from} ${to} | sed "s/.*/SET key:& &/" | redis-cli -h ${door} >/dev/null`);
  const twincut = (...words: string[]): string => {
    const main = fileURLToPath(new URL("../apps/cli/src/main.ts", import.meta.url));
    try {
      return execFileSync("pnpm", ["exec", "tsx", main, ...words], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    } catch (error) {
      return `refused: ${(error as { stderr: string }).stderr}`;
    }
  };

  await fill(1, 2000);
  await kept.next("point", Date.now());
  await kept.leave();
  // These are in no point.
  await fill(2001, 2100);
  const before = await redis("dbsize");
  const machine = await cloud.current("redis");
  cloud.killHypervisor(kept.gate.machine);
  cloud.killHypervisor(machine);
  await cloud.client.machine.stop(machine, { force: true, wait: true });
  await cloud.client.machine.stop(kept.gate.machine, { force: true, wait: true });
  await removeMachine(cloud.client, kept.gate.machine.id, "all");

  const unkept = twincut("unkeep", "redis");
  console.log(unkept);
  const at = Date.now();
  console.log(twincut("start-over", "redis", "--port", "6379"));
  const took = Date.now() - at;
  const back = await cloud.current("redis");
  const verdict = {
    keys_before: Number(before),
    keys_after: Number(await redis("dbsize")),
    last_key_in_the_point: await redis("get key:2000"),
    writes: await redis("set after 1"),
    address_kept: ip(back) === ip(machine),
    unkeep_refused: unkept.includes("all that is left of it"),
    took_ms: took,
  };
  console.log(verdict);
  const right = before === "2100" && verdict.keys_after === 2000 && verdict.last_key_in_the_point === "2000" && verdict.writes === "OK" && verdict.address_kept && verdict.unkeep_refused;
  save("over", { software: "redis 7.4, nothing on disk", verdict }, right ? undefined : "it is not what it was at the newest point");
  code = right ? 0 : 1;
} catch (error) {
  console.error(error);
  save("over", {}, error);
} finally {
  await cloud.close();
}
process.exit(code);
