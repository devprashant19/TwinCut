import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { connect, type Client } from "virtax";
import { closeScenes, dismiss, Gate, inCluster, isKept, Keeper, Past, Staff, staffOf, startOver, unprotect, type Audit, type Cover, type GateOptions, type Input, type KeeperEvent, type Lived, type Looked, type Made, type Moment, type Scene, type Service } from "@twincut/keeper";

const PROGRAM = fileURLToPath(new URL("../../../gate/target/release/twincut-gate", import.meta.url));

/** Whether this runs in a machine of the cluster, as one of the keepers there, and then from one file. */
const INSIDE = inCluster() !== undefined;
const BUNDLE = INSIDE ? process.argv[1]! : fileURLToPath(new URL("../dist/keeper.mjs", import.meta.url));

export const KEEP_USAGE = `\
Keep a machine (VIRTAX_API and VIRTAX_API_KEY say which cluster):

  twincut keep NAME --port PORT [--port PORT ...]   put a gate in front of the machine and keep it
      --service PORT=ADDRESS:PORT   the machine reaches this service through the gate, at PORT
      --every SECONDS               between two points (30)
      --pause SECONDS               how long a copy may take to catch up (3): under load, points are taken sooner
      --points N                    how many to keep (3)
      --history SECONDS             keep older ones too, to look that far back (as far as the gate's memory reaches)
      --gate-memory MIB             the gate's memory (512): a quarter of it is for the log
      --standby                     a second machine on another worker does everything again beside the first one, and
                                    takes over when that is lost: it takes as much memory and work as the first one
      --turns strict|queued|free    one client request at a time (default); as many as there are, for software with
                                    one thread on a machine with one processor; or all at once
      --patience MS                 how long a request may keep its turn without an answer (1000)
      --excuse WHAT                 output that may differ in a replay: http-date, postgres-key or TEXT*LENGTH
      --cover PORT                  answers at this port, of the machine or of a service, that no copy could give
                                    again (random numbers, the time): each waits until a point holds it
      --cover-opening PORT[=N]      only the first N answers of each connection (4), as for TLS and passwords
      --sync                        wait for the disk before passing anything on
      --mirror                      keep the log on another worker as well, before passing anything on: then clients
                                    stay connected when the gate's worker is lost
      --in-cluster                  keep it from two machines in the cluster, on different workers, instead of from
                                    here: one is at work, and when it is lost the other goes on and makes another. They
                                    have the key of VIRTAX_API_KEY, and may do with the cluster what that may
      --api ADDRESS                 the cluster's API as its machines reach it, if that is not VIRTAX_API
      --address IP                  the gate's own address, to have the one of an earlier gate
      --in-place                    step in front of a machine that is in use: the gate gets the machine's own address,
                                    and every connection that clients have open stays so. Name every port at which some
                                    are connected, or it does not begin
      --gate FILE                   the gate's program (gate/target/release/twincut-gate)
      --json                        one JSON object for each event
  twincut keep NAME                 go on keeping a machine that has a gate
                                    (with --port, also when the gate is gone for good: it gets a new one). Of the options
                                    above, --every, --pause, --points, --history, --standby, --in-cluster and --api count
                                    each time. The others are fixed once the gate is made: it says so if one differs
      --try-again                   also when it was given up: try all its points once more
  twincut status NAME               what the gate sees now
  twincut events NAME               what the keepers in the cluster have said
  twincut scene NAME WHEN           show the machine as it was, in a machine of its own that reaches nobody: it lives
                                    everything again up to that moment, while the one that is kept goes on
      --before TEXT                 right before the last request that holds TEXT
      --at PLACE                    right before what came in at this place in the gate's log
      --ago SECONDS                 so long ago (without any of these: as it is now)
      -- COMMAND ...                run this in there, and take it away again
      --close                       take all of them away
  twincut bisect NAME -- CHECK ...  find the one request that broke something: CHECK runs in machines that lived up to
                                    one request or another, and ends with 0 where all is well
      --beside N                    how many of them at once (3)
  twincut audit NAME -- COMMAND ... find out whether somebody changed the machine from inside, where no request shows it, and
                                    between which two points: copies of an old and of a new one that have heard the same
                                    have to be alike. COMMAND prints what is compared (without one, only what clients were told)
      --beside N                    how many of them at once (3)
  twincut heal NAME -- COMMAND ...  the same, and then undo it: the machine is replaced by one from before that, which has
                                    heard all that clients said since. Nobody is disconnected
      --from POINT                  from this point, without looking for it
  twincut rewind NAME WHEN          go back to right before the last request that holds TEXT (--before TEXT), or to right
                                    before a PLACE in the log (--at PLACE): connections break
  twincut start-over NAME --port PORT ...   an ordinary restore of the newest point: connections break
                                    (also when the gate is lost together with the machine)
  twincut unkeep NAME               take the gate and the points away; the machine stays
      --even-if-lost                also when no machine is there, or the gate cannot say that it has all that clients
                                    were told: nothing brings that back
`;

export const KEEP_COMMANDS = new Set(["keep", "status", "events", "scene", "bisect", "audit", "heal", "rewind", "start-over", "unkeep"]);

export async function keep(what: string, args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      // Those without a default here are fixed once a gate is made, and only what somebody asks for is compared with that.
      port: { type: "string", multiple: true },
      service: { type: "string", multiple: true },
      every: { type: "string", default: "30" },
      pause: { type: "string", default: "3" },
      cover: { type: "string", multiple: true },
      "cover-opening": { type: "string", multiple: true },
      points: { type: "string", default: "3" },
      standby: { type: "boolean", default: false },
      turns: { type: "string" },
      excuse: { type: "string", multiple: true },
      patience: { type: "string" },
      sync: { type: "boolean" },
      mirror: { type: "boolean" },
      gate: { type: "string", default: PROGRAM },
      json: { type: "boolean", default: false },
      before: { type: "string" },
      at: { type: "string" },
      ago: { type: "string" },
      from: { type: "string" },
      close: { type: "boolean", default: false },
      beside: { type: "string", default: "3" },
      history: { type: "string" },
      "gate-memory": { type: "string" },
      address: { type: "string" },
      "in-place": { type: "boolean" },
      "in-cluster": { type: "boolean", default: false },
      api: { type: "string" },
      "even-if-lost": { type: "boolean", default: false },
      "try-again": { type: "boolean", default: false },
    },
  });
  const [name, ...command] = positionals;
  if (!name) throw new Error(KEEP_USAGE);
  const { port, turns, patience, excuse, cover, sync, mirror, address } = values;
  if (turns !== undefined && turns !== "strict" && turns !== "queued" && turns !== "free") throw new Error("--turns is strict, queued or free");
  const asked: Partial<Made> = {
    ...(port ? { ports: port.map((p) => number("--port", p, 65_535)) } : {}),
    ...(values.service ? { services: values.service.map(service) } : {}),
    ...(turns ? { turns } : {}),
    ...(patience ? { patience: number("--patience", patience) } : {}),
    ...(excuse ? { excuse } : {}),
    cover: [...(cover ?? []).map((p) => ({ port: number("--cover", p, 65_535) })), ...(values["cover-opening"] ?? []).map(opening)],
    ...(sync ? { sync } : {}),
    ...(mirror ? { mirror } : {}),
    ...(values["in-place"] ? { inPlace: true } : {}),
    ...(address ? { address } : {}),
    ...(values["gate-memory"] ? { memory: number("--gate-memory", values["gate-memory"]) << 20 } : {}),
  };
  const gate = (): GateOptions => {
    const { ports } = asked;
    if (!ports) throw new Error("--port says which port of the machine clients use");
    if (!fs.existsSync(values.gate)) throw new Error(`${values.gate} is not there: pnpm gate builds it`);
    return { program: fs.readFileSync(values.gate), ...asked, ports };
  };
  const say = values.json ? (e: KeeperEvent) => console.log(JSON.stringify(e)) : (e: KeeperEvent) => console.log(`${new Date(e.at).toISOString().slice(11, 23)} ${inWords(e)}`);
  const options = {
    every: number("--every", values.every) * 1000,
    pause: number("--pause", values.pause) * 1000,
    keep: number("--points", values.points),
    standby: values.standby,
    ...(values.history ? { history: number("--history", values.history) * 1000 } : {}),
    tell: say,
  };
  const client = await connect();
  try {
    switch (what) {
      case "status":
        return await status(client, name);
      case "events":
        return await events(client, name);
      case "rewind": {
        const to = values.at ? { place: number("--at", values.at, Number.MAX_SAFE_INTEGER) } : values.before;
        if (!to) throw new Error("--before says which request: a piece of it that no later one holds. Or --at, as bisect says it");
        if (await (await Keeper.resume(client, name, options)).rewind(to)) return 0;
        console.error(`${name} is not back yet, and goes on with that as long as somebody keeps it: twincut status ${name} says how far it is`);
        return 1;
      }
      case "scene": {
        if (values.close) {
          console.log(`${await closeScenes(client, name)} taken away`);
          return 0;
        }
        const { before, at, ago } = values;
        const moment: Moment = before ? { before } : at ? { at: number("--at", at, Number.MAX_SAFE_INTEGER) } : ago ? { ago: number("--ago", ago) * 1000 } : "now";
        return await looking(client, name, (past) => scene(client, past, moment, name, command));
      }
      case "bisect":
        if (command.length === 0) throw new Error("after -- comes a command that ends with 0 where all is well");
        return await looking(client, name, (past) => bisect(client, past, name, command, number("--beside", values.beside, 32)));
      case "audit":
      case "heal": {
        const keeper = await Keeper.resume(client, name, options);
        let from = values.from;
        if (!from) {
          // What was done just now is in no point yet.
          await keeper.point();
          const found = await looking(client, name, (past) => audit(client, past, name, command, number("--beside", values.beside, 32)));
          if (!found.changed) return 0;
          if (what === "audit") return 1;
          if (found.changed.clean.refused) throw new Error("clients were told of it already, so it cannot be undone without them: rewind goes back further, and disconnects them");
          from = found.changed.clean.point;
        }
        await heal(keeper, name, from);
        return 0;
      }
      case "unkeep":
        onceAsked("the machine would be left without an address", () => undefined);
        await unprotect(client, name, { evenIfLost: values["even-if-lost"] });
        return 0;
      case "start-over": {
        onceAsked("the machine would be left without a gate", () => undefined);
        const keeper = await startOver(client, name, gate(), options);
        keeper.stop();
        return await unlessBare(keeper, name, 0);
      }
      default: {
        const staff = values["in-cluster"] ? staffFor(client, name, args, values.gate, values.api) : undefined;
        // Better now than once the gate is there, and nobody would keep it.
        if (!INSIDE) await staff?.findApi();
        // Those that are there go by other words, or by another key.
        const alone = async () => void (values["in-cluster"] && !INSIDE && (await dismiss(client, name)));
        // From outside it is kept only until those in the cluster are there.
        let handedOver = false;
        const tell = (e: KeeperEvent) => {
          say(e);
          if (e.what !== "staffed" || INSIDE) return;
          handedOver = true;
          keeper?.stop();
        };
        const all = { ...options, ...(staff ? { staff } : {}), tell };
        let keeper = undefined as Keeper | undefined;
        let enough = false;
        // To put a gate in front of it takes several steps, and it must not end between two of them.
        onceAsked("the gate is not in front of the machine yet", () => {
          enough = true;
          keeper?.stop();
          return keeper !== undefined;
        });
        if (await isKept(client, name)) {
          keeper = await Keeper.resume(client, name, all);
          // Whoever started those in the cluster was told.
          if (!INSIDE) sameAs(await keeper.gate.made(), asked, name);
          // Those in the cluster have the same words, and may be started again at any time. That is nobody who says so.
          if (values["try-again"] && !INSIDE) await keeper.tryAgain();
          // They stay with one that is given up, for what somebody does about it.
          if ((await keeper.gate.givenUp()) === undefined) await alone();
        } else {
          await alone();
          keeper = await Keeper.protect(client, name, gate(), all);
        }
        if (enough) keeper.stop();
        const ended = await keeper.run();
        if (handedOver) await takenOver(client, name);
        return await unlessBare(keeper, name, ended === "stopped" ? 0 : 1);
      }
    }
  } finally {
    await client.close();
  }
}

const one = <T>(value: T | undefined): readonly T[] => (value ? [value] : []);

/** What is fixed once a gate is made, by the option that says it, in the words that it takes. */
const FIXED: Readonly<Record<string, (made: Partial<Made>) => readonly (string | number | boolean)[]>> = {
  "--port": ({ ports = [] }) => ports,
  "--service": ({ services = [] }) => services.map(({ port, to }) => `${port}=${to}`),
  "--turns": ({ turns }) => one(turns),
  "--patience": ({ patience }) => one(patience),
  "--excuse": ({ excuse = [] }) => excuse,
  "--cover": ({ cover = [] }) => cover.filter((c) => !c.opening).map((c) => c.port),
  "--cover-opening": ({ cover = [] }) => cover.filter((c) => c.opening).map((c) => `${c.port}=${c.opening}`),
  "--sync": ({ sync }) => one(sync),
  "--mirror": ({ mirror }) => one(mirror),
  "--in-place": ({ inPlace }) => one(inPlace),
  "--gate-memory": ({ memory = 0 }) => one(memory >> 20),
  "--address": ({ address }) => one(address),
};

/** Throws if the gate that is there is not what is asked for, and names each difference. What nobody asked for is not compared. */
export function sameAs(made: Made, asked: Partial<Made>, name: string): void {
  const others = Object.entries(FIXED).flatMap(([flag, of]) => {
    const [wish, is] = [asked, made].map((options) => of(options).map(String).sort().join(" ")) as [string, string];
    if (wish === "" || wish === is) return [];
    return [`  ${wish === "true" ? flag : `${flag} ${wish}`}: ${is ? `it has ${is}` : "it was made without"}`];
  });
  if (others.length === 0) return;
  throw new Error(`\
${name} has a gate already, and this is fixed once a gate is made:
${others.join("\n")}
Nothing was changed. Leave it out to go on with the gate as it is. To change it, take the gate away and keep the machine
again with all that the next one is to have: twincut unkeep ${name}, then twincut keep ${name} ... Clients connect anew then.`);
}

/** Whoever wants it to end is heard once: `stop` says whether it ends soon. If not, they hear why, and the next time it ends at once. */
function onceAsked(why: string, stop: () => boolean | undefined): void {
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void (stop() || console.error(`${why}: this ends once that is done, or at once if you ask again`)));
}

/** Without any point the machine is not kept, whatever else went well. */
async function unlessBare(keeper: Keeper, name: string, code: number): Promise<number> {
  if (await keeper.hasPoint().catch(() => true)) return code;
  console.error(`there is no point of ${name}, so nothing brings it back if it is lost: twincut keep ${name} tries again`);
  return 1;
}

/** Waits until one of those in the cluster is at work. What is seen of the cluster's API from here may not be what they see. */
export async function takenOver(client: Client, name: string, patience = 60_000): Promise<void> {
  for (const end = Date.now() + patience; Date.now() < end; await new Promise((r) => setTimeout(r, 250))) {
    const [gate, staff] = await Promise.all([Gate.find(client, name), staffOf(client, name)]).catch(() => []);
    const keeper = await gate?.status().then((s) => s.keeper, () => undefined);
    if (staff?.some(({ as }) => as === keeper)) return;
  }
  throw new Error(`nobody keeps ${name}: the keepers in the cluster are there, and none of them is at work after ${patience / 1000} s. twincut events ${name} says what they see, and --api says where they look for the cluster`);
}

/** The same words as here, so that one of them can also make a new gate if it has to. */
function staffFor(client: Client, name: string, args: readonly string[], gate: string, api = process.env["VIRTAX_API"] ?? ""): Staff {
  if (!fs.existsSync(BUNDLE)) throw new Error(`${BUNDLE} is not there: pnpm build makes it`);
  return new Staff(client, name, {
    program: fs.readFileSync(BUNDLE),
    files: { "twincut-gate": fs.readFileSync(gate) },
    words: ["keep", ...args, ...(INSIDE ? [] : ["--gate", "/twincut/twincut-gate"])],
    api,
    key: process.env["VIRTAX_API_KEY"] ?? "",
  });
}

async function events(client: Client, name: string): Promise<number> {
  const staff = await staffOf(client, name);
  if (staff.length === 0) throw new Error(`no keeper of ${name} runs in the cluster`);
  const said: { at: Date; line: string }[] = [];
  for (const { machine } of staff) for await (const { at, line } of client.machine.logs(machine)) said.push({ at, line: `${machine.on.padEnd(8)} ${line}` });
  for (const { line } of said.sort((a, b) => a.at.getTime() - b.at.getTime())) console.log(line);
  return 0;
}

async function looking<T>(client: Client, name: string, look: (past: Past) => Promise<T>): Promise<T> {
  const enough = new AbortController();
  // What it made is taken away first.
  onceAsked("the machines that were looking are being taken away", () => void enough.abort(new Error("it was called off")));
  const past = await Past.of(client, name, enough.signal);
  try {
    return await look(past);
  } finally {
    await past.close();
  }
}

/** Runs something in there, and says how it ended. */
async function within(client: Client, { machine }: Scene, command: readonly string[]): Promise<{ code: number; output: Uint8Array; errors: Uint8Array }> {
  const { code, output, errors } = await client.machine.exec(machine, [...command]);
  // As a shell would say it: it was not there, or could not be run.
  if (code === 126 || code === 127) throw new Error(`${command.join(" ")}: ${Buffer.from(errors).toString().trim() || "this cannot be run in there"}`);
  return { code, output, errors };
}

async function scene(client: Client, past: Past, moment: Moment, name: string, command: readonly string[]): Promise<number> {
  const scene = await past.open(moment);
  if (command.length > 0) {
    try {
      const { code, output, errors } = await within(client, scene, command);
      process.stdout.write(output);
      process.stderr.write(errors);
      return code;
    } finally {
      await scene.close();
    }
  }
  const { machine, next, played, took } = scene;
  console.log(next ? `${name} right before this came in, at ${clock(next.when)}:\n  ${told(next)}` : `${name} as it was a moment ago`);
  console.log(`lived again from ${scene.point} in ${machine.name}, ${took["played"]} ms after it was asked for: ${played.connections} connections open, ${played.compared} bytes compared with what it said then`);
  console.log(`\nlook at it     vx machine exec ${machine.id} -- COMMAND\ntake it away   twincut scene ${name} --close`);
  return 0;
}

async function bisect(client: Client, past: Past, name: string, command: readonly string[], beside: number): Promise<number> {
  const began = Date.now();
  const tell = ({ good, next, left, took }: Looked) => console.log(`${good ? "well " : "WRONG"} ${next ? `before ${next.place}, ${clock(next.when)}` : "now"}  (one of ${left}, ${took} ms)`);
  const found = await past.bisect(async (scene) => (await within(client, scene, command)).code === 0, { beside, tell });
  const { culprit, inputs, looks } = found;
  console.log(`\nIt was this one, of ${inputs}, found with ${looks} machines in ${((Date.now() - began) / 1000).toFixed(1)} s:\n  ${clock(culprit.when)} ${told(culprit)}`);
  console.log(`\nlook at the machine right before it   twincut scene ${name} --at ${culprit.place}\ngo back to there                      twincut rewind ${name} --at ${culprit.place}`);
  return 0;
}

async function audit(client: Client, past: Past, name: string, command: readonly string[], beside: number): Promise<Audit> {
  const began = Date.now();
  const print = async (scene: Scene): Promise<string> => {
    if (command.length === 0) return "";
    const { code, output, errors } = await within(client, scene, command);
    if (code !== 0) throw new Error(`${command.join(" ")} ended with ${code}: ${Buffer.from(errors).toString().trim()}`);
    return Buffer.from(output).toString().trim();
  };
  const tell = ({ point, taken, print, refused, took }: Lived) => console.log(`${clock(taken)}  ${point}  ${refused ? `REFUSED: ${refused}` : short(print!) || "as clients were told"}  (${took} ms)`);
  const found = await past.audit(print, { beside, tell });
  const spent = `${found.looks} machines in ${((Date.now() - began) / 1000).toFixed(1)} s`;
  if (!found.changed) {
    console.log(`\nNobody changed ${name} from inside since the oldest of ${found.points} points, seen with ${spent}: what came in through the gate explains all of it.`);
    return found;
  }
  const { clean, since } = found.changed;
  console.log(`\n${name} was changed from inside between ${clock(clean.taken)} and ${clock(since.taken)}, seen with ${spent}. No request did that.`);
  if (clean.refused) console.log(`Clients were told of it: ${clean.refused}`);
  else console.log(`  before  ${short(clean.print!)}\n  now     ${short(since.print!)}\n\nundo it, with everybody connected   twincut heal ${name} --from ${clean.point}`);
  return found;
}

async function heal(keeper: Keeper, name: string, from: string): Promise<void> {
  const began = Date.now();
  await keeper.heal(from).catch((error: unknown) => {
    throw new Error(`${name} goes on as it is: ${error instanceof Error ? error.message : String(error)}`);
  });
  const { recovery } = await keeper.gate.status();
  console.log(`${name} is as if that had never been done, and has all that clients wrote since. That took ${((Date.now() - began) / 1000).toFixed(1)} s, and nothing was let in for ${recovery.down_ms} ms of it.`);
}

const short = (text: string) => (text.length > 100 ? `${text.slice(0, 100)}...` : text).replaceAll("\n", " ");

const clock = (when: Date) => when.toISOString().slice(11, 23);

const told = ({ from, connection, port, text }: Input) => `${from === "client" ? `a client on connection ${connection} to port ${port}` : `the service behind port ${port} on connection ${connection}`}: ${text}`;

async function status(client: Client, name: string): Promise<number> {
  const gate = await Gate.find(client, name);
  if (!gate) throw new Error(`${name} has no gate`);
  const s = await gate.status();
  const keepers = (await staffOf(client, name)).map(({ as, machine }) => ({ machine: machine.id, on: machine.on, at_work: as === s.keeper }));
  const given_up = s.state === "lost" || s.state === "refused" ? await gate.givenUp() : undefined;
  console.log(JSON.stringify({ address: gate.address, ...s, ...(given_up ? { given_up } : {}), ...(keepers.length > 0 ? { keepers } : {}) }, null, 2));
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
    case "stepped-in": {
      const begin = e.called.length > 0 ? `. ${e.called.length} that the machine itself had open begin anew: ${e.called.join(", ")}` : "";
      const broke = e.passing > 0 ? `. ${e.passing} that were just beginning or ending broke` : "";
      return `kept, at the machine's own address ${e.address}: ${e.met} connections were open and stay so, after a pause of ${e.pause} ms${broke}${begin}`;
    }
    case "point":
      return `point ${e.point}, ready after ${e.ready} ms`;
    case "no-point":
      return `no point this time: ${e.why}`;
    case "little-room":
      return `the cluster's storage pool is filling up: ${(e.left / 2 ** 30).toFixed(1)} GiB are left for machines to write to. Points are ${(e.every / 1000).toFixed(0)} s apart now, so that they do not use it up. A machine that writes to its disk leaves some of it with every point, and only its removal gives that back, so give the cluster a larger pool`;
    case "lost":
      return `LOST: ${e.why}${e.why === "the machine stopped" ? ". Was that you? It comes back all the same: pause it, or unkeep it first" : ""}`;
    case "cut":
      return `TAKEN OUT: ${e.why}`;
    case "waiting":
      return `waiting, and trying again: ${e.why}`;
    case "cluster-away":
      return `the cluster does not answer, and is asked again and again. Until it does, nothing that is lost comes back: ${e.why}`;
    case "cluster-back":
      return `the cluster answers again, after ${(e.took / 1000).toFixed(1)} s`;
    case "standing-by":
      return `keeper ${e.keeper} is at work. This one goes on once that one is gone, and until then nothing that it was told counts`;
    case "resting":
      return `the machine is ${e.phase}: its clients wait until it goes on, and no points are taken`;
    case "too-early":
      return `${e.why}, and there is no point to go back to yet. So the machine is left as it is: its clients wait, and go on with it once it is well`;
    case "new-log":
      return "the gate's own machine started again, and the end of its log may be gone with that. The machine has all that clients were told and goes on. Connections broke, and the next point comes at once";
    case "too-far":
      return `a copy on ${e.worker} would need ${(e.left / 1000).toFixed(0)} s more, since it is ${e.round_trip_ms.toFixed(0)} ms away from the gate and back. Another one is made that is nearer`;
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
    case "healed":
      return `HEALED from ${e.point}: what was done to the machine from inside since then is undone, and what clients did is not. Nothing was let in for ${e.pause} ms`;
    case "gate-lost":
      return `THE GATE IS LOST: ${e.why}`;
    case "gate-back":
      return `another gate on ${e.on}, ${e.took} ms later, with the same address and all connections`;
    case "mirrored":
      return `the log is kept on ${e.on} as well`;
    case "no-mirror":
      return `the log is kept at the gate only: ${e.why}`;
    case "staffed":
      return `kept from inside the cluster, by keepers on ${e.on.join(" and ")}`;
    case "keeper-moved":
      return `a keeper moved from ${e.from} to ${e.to} while it ran, in ${e.took} ms`;
    case "short-staffed":
      return `another keeper is needed, and cannot be made yet: ${e.why}`;
    case "given-up":
      return `GIVEN UP: ${e.why}\nNothing wrong was passed on, and clients still wait. It stays so until you choose: twincut keep NAME --try-again tries all points once more, twincut rewind goes back further, and twincut start-over makes an ordinary restore.`;
  }
}
