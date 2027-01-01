/**
 * What it costs when the machine and its gate wake each other from one processor to the other. A server that is
 * virtual itself may be slow at that. The same load is measured with both wherever the host puts them, and with both
 * on one processor, in turns.
 *
 *   tsx live/cores.ts [ROUNDS]
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import { Cloud, save, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 3);
const cloud = await Cloud.open("cores");
let code = 0;
try {
  const image = "docker.io/library/redis:7.4-alpine";
  const people = await cloud.machine("people", image, ["sleep", "infinity"]);
  const machine = await cloud.machine("redis", image, ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 600_000, keep: 1 });
  const both = [cloud.hypervisor(machine), cloud.hypervisor(kept.gate.machine)];
  const every = `0-${os.cpus().length - 1}`;
  // What /proc/PID/stat calls guest_time, in hundredths of a second.
  const busy = () => both.map((pid) => Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1]!.split(" ")[40]) * 10).reduce((a, b) => a + b);
  const rows = [];
  for (let round = 1; round <= rounds; round++)
    for (const [where, cpus] of [["anywhere", every], ["on one processor", "1"]] as const) {
      for (const pid of both) execFileSync("sudo", ["taskset", "-apc", cpus, String(pid)]);
      for (const connections of [1, 8]) {
        const run = (n: number) => cloud.sh(people, `redis-benchmark -h ${kept.address} -c ${connections} -n ${n} -t incr --csv | tail -1`, 300);
        await run(3000);
        const before = busy();
        const { out } = await run(15_000);
        const requests_per_second = Number(out.split(",")[1]?.replaceAll('"', ""));
        if (!requests_per_second) throw new Error(`no figures: ${out}`);
        rows.push({ round, where, connections, requests_per_second, guest_us_per_request: Math.round(((busy() - before) * 1000) / 15_000) });
      }
    }
  console.table(rows);
  save("cores", { worker: `${os.cpus().length} x ${os.cpus()[0]?.model}`, rows });
  await kept.stop();
} catch (error) {
  console.error(error);
  save("cores", {}, error);
  code = 1;
} finally {
  await cloud.close();
}
process.exit(code);
