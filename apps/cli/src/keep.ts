import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { connect, type Client } from "virtax";
import { Gate, Keeper, startOver, unprotect, type Cover, type GateOptions, type KeeperEvent, type Service } from "@twincut/keeper";

const PROGRAM = fileURLToPath(new URL("../../../gate/target/release/twincut-gate", import.meta.url));

export const KEEP_USAGE = `\
Keep a machine (VIRTAX_API and VIRTAX_API_KEY say which cluster):

  twincut keep NAME --port PORT [--port PORT ...]   put a gate in front of the machine and keep it
      --service PORT=ADDRESS:PORT   the machine reaches this service through the gate, at PORT
      --every SECONDS               between two points (30)
      --pause SECONDS               how long a copy may take to catch up (3): under load, points are taken sooner
      --points N                    how many to keep (3)
      --standby                     a second machine on another worker does everything again beside the first one, and
                                    takes over when that is lost: it takes as much memory and work as the first one
      --turns strict|free           one client request at a time (default), or all at once
      --patience MS                 how long a request may keep its turn without an answer (1000)
      --excuse WHAT                 output that may differ in a replay: http-date, postgres-key or TEXT*LENGTH
      --cover PORT                  answers at this port, of the machine or of a service, that no copy could give
                                    again (random numbers, the time): each waits until a point holds it
      --cover-opening PORT[=N]      only the first N answers of each connection (4), as for TLS and passwords
      --sync                        wait for the disk before passing anything on
      --address IP                  the gate's own address, to have the one of an earlier gate
      --gate FILE                   the gate's program (gate/target/release/twincut-gate)
      --json                        one JSON object for each event
  twincut keep NAME                 go on keeping a machine that has a gate
                                    (with --port, also when the gate is gone for good: it gets a new one)
  twincut status NAME               what the gate sees now
  twincut rewind NAME --before TEXT go back to right before the last request that holds TEXT: connections break
  twincut start-over NAME --port PORT ...   an ordinary restore of the newest point: connections break
                                    (also when the gate is lost together with the machine)
  twincut unkeep NAME               take the gate and the points away; the machine stays
      --even-if-lost                also when no machine is there: nothing brings it back after that
`;

export const KEEP_COMMANDS = new Set(["keep", "status", "rewind", "start-over", "unkeep"]);

export async function keep(command: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      port: { type: "string", multiple: true, default: [] },
      service: { type: "string", multiple: true, default: [] },
      every: { type: "string", default: "30" },
      pause: { type: "string", default: "3" },
      cover: { type: "string", multiple: true, default: [] },
      "cover-opening": { type: "string", multiple: true, default: [] },
      points: { type: "string", default: "3" },
      standby: { type: "boolean", default: false },
      turns: { type: "string", default: "strict" },
      excuse: { type: "string", multiple: true, default: [] },
      patience: { type: "string", default: "1000" },
      sync: { type: "boolean", default: false },
      gate: { type: "string", default: PROGRAM },
      json: { type: "boolean", default: false },
      before: { type: "string" },
      address: { type: "string" },
      "even-if-lost": { type: "boolean", default: false },
    },
  });
  const [name] = positionals;
  if (!name) throw new Error(KEEP_USAGE);
  const gate = (): GateOptions => {
    if (values.port.length === 0) throw new Error("--port says which port of the machine clients use");
    if (values.turns !== "strict" && values.turns !== "free") throw new Error("--turns is strict or free");
    if (!fs.existsSync(values.gate)) throw new Error(`${values.gate} is not there: pnpm gate builds it`);
    return {
      program: fs.readFileSync(values.gate),
      ports: values.port.map((p) => number("--port", p, 65_535)),
      services: values.service.map(service),
      turns: values.turns,
      patience: number("--patience", values.patience),
      excuse: values.excuse,
      cover: [...values.cover.map((p) => ({ port: number("--cover", p, 65_535) })), ...values["cover-opening"].map(opening)],
      sync: values.sync,
      ...(values.address ? { address: values.address } : {}),
    };
  };
  const options = {
    every: number("--every", values.every) * 1000,
    pause: number("--pause", values.pause) * 1000,
    keep: number("--points", values.points),
    standby: values.standby,
    tell: values.json ? (e: KeeperEvent) => console.log(JSON.stringify(e)) : (e: KeeperEvent) => console.log(`${new Date(e.at).toISOString().slice(11, 23)} ${inWords(e)}`),
  };
  const client = await connect();
  try {
    switch (command) {
      case "status":
        return await status(client, name);
      case "rewind":
        if (!values.before) throw new Error("--before says which request: a piece of it that no later one holds");
        return (await (await Keeper.resume(client, name, options)).rewind(values.before)) ? 0 : 1;
      case "unkeep":
        await unprotect(client, name, { evenIfLost: values["even-if-lost"] });
        return 0;
      case "start-over":
        (await startOver(client, name, gate(), options)).stop();
        return 0;
      default: {
        const known = await Gate.find(client, name);
        const keeper = known && !(await known.gone()) ? await Keeper.resume(client, name, options) : await Keeper.protect(client, name, gate(), options);
        for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => keeper.stop());
        return (await keeper.run()) === "stopped" ? 0 : 1;
      }
    }
  } finally {
    await client.close();
  }
}

async function status(client: Client, name: string): Promise<number> {
  const gate = await Gate.find(client, name);
  if (!gate) throw new Error(`${name} has no gate`);
  const s = await gate.status();
  console.log(JSON.stringify({ address: gate.address, ...s }, null, 2));
  return s.state === "live" ? 0 : 1;
}

function number(flag: string, text: string, most = 1e9): number {
  const n = Number(text);
  if (!Number.isInteger(n) || n < 1 || n > most) throw new Error(`${flag} ${text}: a whole number from 1 to ${most}`);
  return n;
}

function service(text: string): Service {
  const [port = "", to = ""] = text.split("=");
  if (!/^\d+(\.\d+){3}:\d+$/.test(to)) throw new Error(`--service ${text}: PORT=ADDRESS:PORT`);
  return { port: number("--service", port, 65_535), to };
}

function opening(text: string): Cover {
  const [port = "", answers = "4"] = text.split("=");
  return { port: number("--cover-opening", port, 65_535), opening: number("--cover-opening", answers) };
}

/** What `keep` prints of an event, after the time. */
export function inWords(e: KeeperEvent): string {
  switch (e.what) {
    case "protected":
      return `kept: clients connect to ${e.address}`;
    case "point":
      return `point ${e.point}, ready after ${e.ready} ms`;
    case "no-point":
      return `no point this time: ${e.why}`;
    case "lost":
      return `LOST: ${e.why}`;
    case "cut":
      return `TAKEN OUT: ${e.why}`;
    case "waiting":
      return `waiting for the cluster, and trying again: ${e.why}`;
    case "refused":
      return `REFUSED ${e.point}${e.paced ? " at the original pace" : ""}: ${e.why}`;
    case "second":
      return `a second machine on ${e.on} does everything again beside the first one, from ${e.point} on, at ${e.address}`;
    case "second-gone":
      return `no second machine for now: ${e.why}`;
    case "recovered": {
      const { point, age, gate, from, to, second } = e.recovery;
      const moved = from && to && from !== to ? ` on ${to}, not ${from}` : "";
      if (second) return `BACK${moved}: the second machine took over, ${gate.down_ms} ms after the loss was noticed: ${gate.fed_again} bytes it did not have yet`;
      return `BACK${moved} from ${point}, ${(age / 1000).toFixed(1)} s old, ${gate.down_ms} ms after the loss was noticed: ${gate.fed_again} bytes fed again, ${gate.compared} compared`;
    }
    case "given-up":
      return `GIVEN UP: ${e.why}\nNothing wrong was passed on, and clients still wait. twincut start-over makes an ordinary restore.`;
  }
}
