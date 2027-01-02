/** What it brings when the gate looks for the next message for a while before it sleeps. */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { Cloud, save, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 3);
const cloud = await Cloud.open("spin");
let code = 0;
try {
  const image = "docker.io/library/redis:7.4-alpine";
  const people = await cloud.machine("people", image, ["sleep", "infinity"]);
  const rows: Record<string, unknown>[] = [];
  const redis = ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"];
  const time = (pid: number) => Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[40]) * 10_000;
  const measure = async (way: string, spin: number | string, address: string, pids: number[]) => {
    for (const connections of [1, 8, 50]) {
      const run = (n: number) => cloud.sh(people, `redis-benchmark -h ${address} -c ${connections} -n ${n} -t incr --csv | tail -1`, 300);
      await run(3000);
      const before = pids.map(time);
      const { out } = await run(40_000);
      const [, rps, , , p50, , p99] = out.trim().split(",").map((x) => Number(x.replaceAll('"', "")));
      rows.push({ way, spin, connections, rps, p50, p99, guest_us: pids.map((p, i) => Math.round((time(p) - before[i]!) / 40_000)).join("+") });
    }
  };
  const plain = await cloud.machine("plain", image, redis);
  const net = plain.devices.find((d) => d.kind === "net");
  for (let round = 1; round <= rounds; round++) await measure("direct", "-", net?.kind === "net" ? net.ip : "", [cloud.hypervisor(plain)]);
  await cloud.lose("plain", "removed");
  for (const turns of ["strict", "queued"] as const) {
    const machine = await cloud.machine(turns, image, redis);
    const kept = await Watched.keep(cloud, turns, { ports: [6379], turns }, { every: 600_000, keep: 1 });
    const pids = [cloud.hypervisor(machine), cloud.hypervisor(kept.gate.machine)];
    for (let round = 1; round <= rounds; round++)
      for (const spin of [0, 30, 100, 300]) {
        console.log(await cloud.sh(kept.gate.machine, `/twincut/gate ctl spin ${spin} | head -c 100`, 20));
        await measure(turns, spin, kept.address, pids);
      }
    await kept.stop();
    await cloud.lose(turns, "removed");
  }
  console.table(rows);
  const keys = new Map<string, number[]>();
  for (const r of rows) keys.set(`${r.way} ${r.spin} ${r.connections}`, [...(keys.get(`${r.way} ${r.spin} ${r.connections}`) ?? []), r.rps as number]);
  for (const [k, v] of keys) console.log("MIDDLE", k, v.sort((a, b) => a - b)[v.length >> 1]);
  console.log("HOST", os.cpus().length, os.cpus()[0]?.model, execFileSync("sh", ["-c", "cat /sys/module/kvm/parameters/halt_poll_ns"], { encoding: "utf8" }));
  save("spin", { rows });
} catch (error) {
  console.error(error);
  code = 1;
} finally {
  await cloud.close();
}
process.exit(code);
