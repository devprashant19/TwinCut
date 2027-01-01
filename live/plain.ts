/**
 * What to compare with: the same Redis, load and deaths without TwinCut. Points are taken as often, and
 * an ordinary restore brings the newest one back at the same address. The clients do what clients do:
 * they connect again and go on.
 *
 *   tsx live/plain.ts [ROUNDS]
 */
import type { NetState, OciPoint } from "virtax";
import { Cloud, DEATHS, MIB, PROOF, save, sleep } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 4);
const cloud = await Cloud.open("plain");
try {
  const { client } = cloud;
  let machine = await cloud.machine("plain", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const net = machine.devices.find((d): d is NetState => d.kind === "net")!;
  const people = await cloud.machine("plain-clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB });
  await cloud.put(people, PROOF);
  let point: OciPoint | undefined;
  let busy = false;
  let taken = 0;
  const points = setInterval(() => {
    if (busy) return;
    busy = true;
    const from = machine.id;
    client.machine
      .capture(machine, { name: `plain-${++taken}` }, { wait: true })
      .then((p) => void (from === machine.id && (point = p)), () => undefined)
      .finally(() => (busy = false));
  }, 4000);
  const load = cloud.sh(people, `python3 -u /clients.py ${net.ip}:6379 --clients 8 --seconds 7200 --stop /done --rate 150 --grace 60 --again --out /history.jsonl`);
  let over = false;
  load.finally(() => (over = true)).catch(() => undefined);
  await sleep(6000);
  for (let i = 0; i < rounds; i++) {
    const how = DEATHS[i % DEATHS.length]!;
    await sleep(1000 + Math.random() * 4000);
    console.log(`--- ${how}, back from ${point?.name}`);
    await cloud.lose("plain", how);
    for (let tries = 0; ; tries++) {
      try {
        if (how !== "removed") {
          await client.machine.stop(machine, { force: true, wait: true }).catch(() => undefined);
          await client.machine.remove(machine);
        }
        break;
      } catch (error) {
        if (tries > 50) throw error;
        await sleep(100);
      }
    }
    const made = await client.machine.create(
      { name: "plain", labels: { "twincut-live": "yes" }, from: await client.image.point(point!), devices: [client.machine.device.net({ name: net.name, network: net.network, ip: net.ip })] },
      { wait: true },
    );
    if (!("arrived" in made) || made.arrived.kind !== "oci") throw new Error("the restore did not start");
    machine = made.arrived;
  }
  if (over) throw new Error("the clients were done before the last loss");
  // For those that have to connect again.
  await sleep(5000);
  await cloud.sh(people, "touch /done");
  await load;
  clearInterval(points);
  save("plain", { software: "redis 7.4, nothing on disk", rounds, ...(await cloud.judge(people)) });
} catch (error) {
  save("plain", { rounds, ...(await cloud.remains("plain-clients")) }, error);
  throw error;
} finally {
  await cloud.close();
}
process.exit(0);
