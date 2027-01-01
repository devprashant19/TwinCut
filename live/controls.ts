/**
 * What each safeguard of the gate is good for: the same losses, once with the gate as it is and once with a gate that
 * was built without that safeguard (gate/tests/broken). No switch of the gate does this. What has to come of each is said
 * beforehand (safeguards.ts), and the run fails if anything else does.
 *
 *   tsx live/controls.ts [LOSSES] [PATCH]
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { OciMachine } from "virtax";
import { Cloud, DEATHS, MIB, PROOF, save, sleep, Watched } from "./cloud.js";
import { fault, rows, SAFEGUARDS, type Loss, type Safeguard, type Side } from "./safeguards.js";

const losses = Number(process.argv[2] ?? 4);
const guards = SAFEGUARDS.filter((g) => !process.argv[3] || g.patch === process.argv[3]);
const POINTS = { every: 3000, keep: 3 };
const unfinished: object[] = [];

function withoutIt({ patch }: Safeguard): Uint8Array {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gate-"));
  try {
    execFileSync("python3", [fileURLToPath(new URL("../gate/tests/broken/try.py", import.meta.url)), "--build", patch, path.join(dir, "gate")], { stdio: ["ignore", "inherit", "inherit"] });
    return fs.readFileSync(path.join(dir, "gate"));
  } finally {
    fs.rmSync(dir, { recursive: true });
  }
}

/** Starts the machine again, and lets the gate go on only once the new kernel and the new Redis answer. */
async function startAgainUnseen(cloud: Cloud, name: string, gate: OciMachine): Promise<void> {
  const machine = await cloud.current(name);
  const signal = (which: string) => cloud.sh(gate, `pkill -${which} -f '^/twincut/gate run'`);
  const boot = () => cloud.sh(machine, "cat /proc/sys/kernel/random/boot_id && redis-cli ping", 2).then((r) => (r.out.includes("PONG") ? r.out : undefined), () => undefined);
  const before = await boot();
  if (!before) throw new Error(`${name} does not answer`);
  await signal("STOP");
  try {
    await cloud.lose(name, "reset");
    for (const end = Date.now() + 8000; ; await sleep(20)) {
      const now = await boot();
      if (now && now !== before) return;
      if (Date.now() > end) throw new Error(`${name} did not start again`);
    }
  } finally {
    await signal("CONT");
  }
}

async function side(guard: Safeguard, on: boolean, program?: Uint8Array): Promise<Side & { history: object; gate?: object }> {
  const name = `${guard.patch}-${on ? "with" : "without"}`;
  const cloud = await Cloud.open(name);
  try {
    if (guard.threads) {
      const server = await cloud.machine(name, "docker.io/library/python:3.12-alpine", ["sh", "-c", "until [ -e /ready ]; do sleep 0.1; done; exec python3 /server.py"]);
      await cloud.put(server, { "/server.py": "../proof/server.py" });
      await cloud.sh(server, "touch /ready");
      await sleep(1500);
    } else await cloud.machine(name, "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
    const people = await cloud.machine(`${name}-clients`, "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: (guard.load[0] ? 512 : 1024) * MIB });
    await cloud.put(people, PROOF);
    const kept = await Watched.keep(cloud, name, { ports: [6379], turns: guard.turns, ...(program ? { program } : {}) }, POINTS);
    const [rate, before] = guard.load;
    const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients 8 --seconds 3600 --stop /done --rate ${rate} --grace 20 --tickets --out /history.jsonl`);
    // If something else goes wrong first, that is what is told.
    load.catch(() => undefined);
    const happened: Loss[] = [];
    await sleep(before * 1000);
    while (happened.length < losses) {
      await sleep(1000 + Math.random() * 3000);
      const death = DEATHS[happened.length % DEATHS.length]!;
      const began = Date.now();
      if (guard.still) await startAgainUnseen(cloud, name, kept.gate.machine);
      else await cloud.lose(name, death);
      const at = guard.still ? Date.now() : began;
      const lost = await kept.next("lost", began, 5000).catch(() => undefined);
      // A copy that says nothing is refused after ten seconds, and there are up to four to try.
      const back = lost && (await kept.next("recovered", lost.at, 120_000).catch(() => undefined));
      happened.push({ how: guard.still ? "started again while the gate stood still" : death, ...(lost ? { why: lost.why, noticed_ms: Math.max(0, lost.at - at) } : {}), ...(back ? { back_ms: back.at - at, point_age_ms: back.recovery.age } : {}) });
      if (!back) break;
      await kept.next("point", back.at);
    }
    await cloud.sh(people, "touch /done");
    console.log((await load).out);
    const refused = kept.events.filter((e) => e.what === "refused");
    const { verdict, history } = await cloud.judge(people);
    await kept.stop();
    return {
      name: `${guard.patch}, ${on ? "with" : "without"} the safeguard`,
      patch: guard.patch,
      on,
      ...(program ? { gate: { patch: `gate/tests/broken/${guard.patch}.patch`, sha256: createHash("sha256").update(program).digest("hex") } } : {}),
      asked_for: losses,
      losses: happened,
      refusals: refused.length,
      ...(refused[0] ? { refused: refused[0].why } : {}),
      verdict,
      history,
    };
  } catch (error) {
    unfinished.push({ name, error: String(error), ...(await cloud.remains(`${name}-clients`)) });
    throw error;
  } finally {
    await cloud.close();
  }
}

const programs = guards.map(withoutIt);
const results: Side[] = [];
const faults: string[] = [];
for (const [i, guard] of guards.entries()) {
  for (const on of [false, true]) {
    console.log(`=== ${guard.name}: ${on ? "with" : "without"}`);
    try {
      const its = await side(guard, on, on ? undefined : programs[i]);
      results.push(its);
      const wrong = fault(guard, its);
      if (wrong) faults.push(`${its.name}: ${wrong}`);
    } catch (error) {
      console.error(error);
      faults.push(`${guard.patch}, ${on ? "with" : "without"}: ${String(error)}`);
    }
  }
}
for (const row of rows(results)) console.log(`${row[0]}\n  losses:     ${row[1]}\n  without it: ${row[2]}. ${row[3]}\n  with it:    ${row[4]}`);
for (const wrong of faults) console.error(wrong);
const all = guards.length === SAFEGUARDS.length;
save(all ? "controls" : `controls-${guards[0]?.patch}`, { software: "redis 7.4, and proof/server.py where requests are to race", every_ms: POINTS.every, results, ...(unfinished.length > 0 ? { unfinished } : {}) }, faults.length > 0 ? faults.join("; ") : undefined);
process.exit(faults.length > 0 ? 1 : 0);
