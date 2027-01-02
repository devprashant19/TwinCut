/**
 * Writes the figures of the README and of docs/results.md from the saved runs in evidence/live, so that none of them
 * is typed.
 *
 *   tsx live/report.ts           rewrites them
 *   tsx live/report.ts --check   fails when they are not what the runs say
 */
import fs from "node:fs";
import { rows, type Side } from "./safeguards.js";
import type { Server } from "./servers.js";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
interface Run { run: string; commit: string; about?: { virtax: string; kernel: string } }
const all: Run[] = [];
/** Only for what a run has shown already. */
const maybe = <T>(name: string): (T & Run) | undefined => {
  const file = at(`evidence/live/${name}.json`);
  if (!fs.existsSync(file)) return undefined;
  const run = JSON.parse(fs.readFileSync(file, "utf8")) as T & Run;
  all.push(run);
  return run;
};
const read = <T>(name: string): T & Run => {
  const run = maybe<T>(name);
  if (!run) throw new Error(`there is no run for ${name}`);
  return run;
};
const n = (x: number) => Math.round(x).toLocaleString("en-US");
const s = (ms: number, digits = 1) => `${(ms / 1000).toFixed(digits)} s`;
const range = (ms: number[]) => `${(Math.min(...ms) / 1000).toFixed(1)} to ${s(Math.max(...ms))}`;
const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
const middle = (x: number[]) => [...x].sort((a, b) => a - b)[x.length >> 1] ?? NaN;
const table = (head: string[], rows: (string | number)[][]) => [head, head.map((_, i) => (i && /^[*\d]/.test(String(rows[0]?.[i])) ? "---:" : "---")), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");

interface Verdict {
  acknowledged_writes: number;
  counted: number;
  lost: number;
  forgotten: number | null;
  doubled: number;
  broken: number;
  breaks: number;
  unanswered: number;
  connections: number;
  longest_wait_s: number;
}
interface Round {
  how: string;
  /** From the moment it was killed until its clients had it back. */
  back_ms: number;
  replay_ms: number;
  point_age_ms: number;
  took: Record<string, number>;
}

interface Losses { rounds: Round[]; verdict: Verdict; rate: number }
const strict = read<Losses>("rounds-strict");
const standby = maybe<Losses>("rounds-strict-standby");
const queued = maybe<Losses & { answers_per_second: number }>("rounds-queued");
const queuedFull = maybe<Losses & { answers_per_second: number }>("full-queued");
const plain = read<{ rounds: number; verdict: Verdict }>("plain");
const free = read<{ asked_for: number; recovered: number; refused?: string; verdict: Verdict }>("rounds-free");
const over = read<{ verdict: { keys_before: number; keys_after: number; took_ms: number } }>("over").verdict;
// The same, many more times in a row.
const long = read<{ rounds: Round[]; verdict: Verdict; rate: number }>("long-strict");
// The same with nothing that holds the clients back, and points as far apart as they are by default.
const full = read<{ every_ms: number; answers_per_second: number; rounds: Round[]; verdict: Verdict }>("full-strict");
const longFree = read<typeof free>("long-free");
const orders = read<{ rounds: Round[]; verdict: Record<string, number> }>("orders");
interface Postgres {
  transactions_per_second: { direct: number; gated: number };
  rounds: Round[];
  verdict: { pgbench_counted: number; history_holds: number; clients_aborted: number; open_transaction_told: string[] };
}
const postgres = { strict: read<Postgres>("postgres-strict"), free: read<Postgres>("postgres-free") };
const faults = read<{ results: { fault: string; clients: string; verdict: Verdict }[] }>("faults");
const rewind = read<{ verdict: { keys_before: number; keys_after_flushall: number; keys_after_rewind: number; took_ms: number } }>("rewind");
interface Workers {
  workers: number;
  dead_after_s: number;
  rounds: (Round & { from: string; to: string; fed_again: number; noticed_ms: number; both?: boolean })[];
  verdict: Verdict;
}
interface Inside { rounds: { how: string; worker: string; lost: string[]; back_ms: number }[]; verdict: Verdict }
const workers = read<Workers>("workers");
const workersStandby = maybe<Workers>("workers-standby");
// The worker of the gate, and the log on another one.
const gates = maybe<Workers>("gates");
// Two workers in turn, with the keepers in the cluster as well.
const inside = maybe<Inside>("inside");
// The same on servers that are really apart.
type Apart = Workers & { servers: Server[] };
const separate = maybe<Apart>("servers");
const separateGates = maybe<Apart>("servers-gates");
const software = maybe<{ losses_each: number; clients: number; results: { software: string; ok: boolean; answers?: number; longest_wait_s?: number; losses?: { back_ms: number }[]; cover?: object; because?: string; why?: string }[] }>("software");
const past = maybe<{ rounds: { inputs: number; looks: number; took_ms: number; scene: { connections: number } }[]; beside: number; verdict: Verdict }>("past");
interface SteppedIn extends Losses {
  turns: string;
  mirror: boolean;
  stepped_in: { met: number; passing: number; pause_ms: number; watched: { answers: number; longest_wait_ms: number; half_within_ms: number } };
}
interface Healed {
  rounds: { points: number; looks: number; audit_ms: number; between_ms: number; requests_since: number; heal_ms: number; pause_ms: number }[];
  told: { read: string; heal_refused: string };
  losses: number;
  verdict: Verdict;
}
interface Visits {
  rounds: (Round & { refused_first: number })[];
  verdict: { visits: number; visits_per_second: number; number_given_twice: number; number_of_somebody_else: number; counted_and_not_told: number; door_closed: number; longest_wait_ms: number };
}
const visits = maybe<Visits>("visits");
const healed = (["heal", "heal-standby"] as const).flatMap((name) => maybe<Healed>(name) ?? []);
const steppedIn = (["step-in", "step-in-queued", "step-in-mirror"] as const).flatMap((name) => maybe<SteppedIn>(name) ?? []);
interface Speed { worker: string; rows: { way: string; connections: number; pipeline: number; requests_per_second: number; p50_ms: number; rounds: number[] }[] }
const speed = read<Speed>("speed");
// The same on a server with another processor, from another run.
const elsewhere = read<Speed>("speed-elsewhere");
// The gate and the machine on two processors and on one.
interface Cores { worker: string; rows: { where: string; connections: number; requests_per_second: number; guest_us_per_request: number }[] }
const [cores, coresElsewhere] = [read<Cores>("cores"), read<Cores>("cores-elsewhere")];
const processor = (from: { worker: string }) => from.worker.replace(/^\d+ x /, "").replace(/\((R|TM)\)/g, "").replace(/ \d+-Core Processor/, "").replace("INTEL XEON PLATINUM", "Intel Xeon Platinum");

const processors = (from: { worker: string }) => Number(/^\d+/.exec(from.worker)?.[0]);

const controls = maybe<{ results: Side[] }>("controls");

const tour = read<{ scenes: { lines: { at: number; who: string; text: string }[] }[] }>("tour");

/** Some runs are from before the evidence said it itself. This is what was installed at their commits. */
const INSTALLED: Record<string, string> = {
  "349969e667051458c20aa4a1c1dfc671ddbd4e63": "0.1.27",
  "54fe63a9a87a9b122724521bfa2ff7e5fbf5ecd6": "0.1.27",
  "66cb97cd3d43dccc5cfa183c93e2fb2099e73d1d": "0.1.27",
  "f25b96e6dd9b83eb02fce049fc145811f2e82cc6": "0.1.29",
  "fd7327181491314b56c940e57cd6c2c83cb03370": "0.1.29",
};
const virtax = (r: Run) => {
  const version = r.about?.virtax ?? INSTALLED[r.commit];
  if (!version) throw new Error(`${r.run} does not say with which Virtax it was`);
  return version;
};
const runs = [...new Set(all.map((r) => r.run))];
const histories = fs.readdirSync(at("evidence/live")).filter((f) => f.endsWith(".history.json.gz")).length;
const again = histories
  ? `\`python3 proof/check.py evidence/live/\` judges the ${histories} histories that are kept there once more, on any computer with Python.${all.every((r) => r.about) ? "" : " The older runs kept none."}`
  : "These runs are from before the histories were kept, so nobody can judge them again from here.";
const versions = [...new Set(all.map(virtax))].sort().join(" or ");
const listed = runs.map((r) => `[${r.split("/").at(-1)}](${r})`).join(", ");
const from = `The figures come from the runs ${listed} on GitHub's servers, where Virtax ${versions} was installed for each. What the Redis clients wrote down was judged by [\`proof/check.py\`](../proof/check.py), which shares no code with the rest. ${again} [\`live/report.ts\`](../live/report.ts) writes the figures from the files in [\`evidence/live\`](../evidence/live), and CI fails when they differ.`;
const worst = [...long.rounds].sort((a, b) => b.back_ms - a.back_ms)[0]!;
/** How many times as fast as it was written the log was gone through. */
const pace = (rounds: Round[]) => (sum(rounds.map((r) => r.point_age_ms)) / sum(rounds.map((r) => r.replay_ms))).toFixed(1).replace(/\.0$/, "");
const kinds = [...new Set(strict.rounds.map((r) => r.how))].join(", ");

const none = (v: Verdict) => `${n(v.acknowledged_writes)} writes told, ${v.forgotten} gone, ${v.doubled} doubled, ${v.broken} connections broken`;
const summed = (v: Verdict, waited = `${v.longest_wait_s.toFixed(1)} s`) => [n(v.acknowledged_writes), n(v.forgotten ?? NaN), n(v.doubled), v.breaks || v.broken, waited];

/** One line for each kind of loss. Only runs whose clients never connect again. */
const cutOff = (run: Apart | undefined) => run?.rounds.filter((r) => r.how.startsWith("cut off")).length ?? 0;
const kindsOfLoss: [string, string, (Losses | Workers | Inside | undefined)][] = [
  ["The machine: kernel panic, reset, hypervisor killed, removed", "killed-in-four-ways", strict],
  [`The same, ${long.rounds.length} times in a row`, "killed-in-four-ways", long],
  ["The machine, with a second one in step (`--standby`)", "with-a-second-machine", standby],
  ["The machine, with many requests in it at once (`--turns queued`)", "many-requests-at-once", queued],
  ["The whole worker of the machine, killed or cut off", "the-whole-worker-gone", workers],
  ["The same, with a second machine on another worker", "the-whole-worker-gone", workersStandby],
  ["The worker of the gate, with the log on another one (`--mirror`)", "the-gates-worker-gone", gates],
  [`The server of the machine cut off (${cutOff(separate)} times), or the machine alone removed (${(separate?.rounds.length ?? 0) - cutOff(separate)}), on servers that are really apart`, "on-separate-servers", separate],
  ["The server of the gate, on servers that are really apart (`--mirror`)", "on-separate-servers", separateGates],
  ["Either of two workers that all of TwinCut is on (`--in-cluster`)", "nobody-outside", inside],
];
const summary = table(
  ["What was lost", "Times", "Half were back within", "Writes told", "Gone", "Doubled", "Connections broken", "Longest wait"],
  [
    ...kindsOfLoss.flatMap(([what, where, run]) => (run ? [[`[${what}](docs/results.md#${where})`, run.rounds.length, s(middle(run.rounds.map((r) => r.back_ms))), ...summed(run.verdict)]] : [])),
    ["*For comparison: the machine, and an ordinary restore of the last point*", plain.rounds, "", ...summed(plain.verdict)],
  ],
);

const redis = `Redis with nothing on disk, eight clients that each ask at most ${strict.rate} times in a second for a number and store it, killed ${strict.rounds.length} times in turn by: ${kinds}. Both columns start from points of the same kind, taken every four seconds.

${table(
  ["", "TwinCut", "An ordinary restore"],
  [
    ["Times the machine was lost", strict.rounds.length, plain.rounds],
    ["Writes that clients were told of", n(strict.verdict.acknowledged_writes), n(plain.verdict.acknowledged_writes)],
    ["Values of a shared counter that they were told", n(strict.verdict.counted), n(plain.verdict.counted)],
    ["of those, gone afterwards", `**${n(strict.verdict.forgotten ?? NaN)}**`, n(plain.verdict.forgotten ?? NaN)],
    ["given to two clients", `**${n(strict.verdict.doubled)}**`, n(plain.verdict.doubled)],
    ["Connections broken", `**${strict.verdict.broken}** of ${strict.verdict.connections}`, `${plain.verdict.breaks}, all ${plain.verdict.connections} at a time`],
    ["Longest wait for an answer", `${strict.verdict.longest_wait_s.toFixed(1)} s`, `${plain.verdict.longest_wait_s.toFixed(1)} s`],
  ],
)}

From the moment the machine was killed until its clients had it back took ${range(strict.rounds.map((r) => r.back_ms))}. The points it came back from were ${range(strict.rounds.map((r) => r.point_age_ms))} old, and the copies went through the log ${pace(strict.rounds)} times as fast as it was written. More was written in the other column because no gate stood in the way ([what it costs](#what-it-costs)).

**With as much load as the gate lets through**, the copy has more to catch up on. Here the same clients ask again as soon as they have an answer, and points are ${full.every_ms / 1000} s apart, as they are if you do not say otherwise:

${table(
  ["What was done", "The point was", "Back after", "of that, going through the log"],
  full.rounds.map((r) => [r.how, `${s(r.point_age_ms)} old`, s(r.back_ms), s(r.replay_ms)]),
)}

${none(full.verdict)}. The copies went through the log ${pace(full.rounds)} times as fast as it was written, and the longest wait for an answer was ${full.verdict.longest_wait_s.toFixed(1)} s. If that is too long, take points more often with \`--every\`, or say with \`--pause\` how long it may be.

**${long.rounds.length} times in a row.** In a run of its own, with at most ${long.rate} rounds of requests a second from each, eight clients kept their eight connections while the machine was lost ${long.rounds.length} times in the same four ways: ${none(long.verdict)}. Half of the losses were over within ${s(middle(long.rounds.map((r) => r.back_ms)))} of the kill, and the longest took ${s(worst.back_ms)}. No client waited longer than ${long.verdict.longest_wait_s.toFixed(1)} s for an answer.`;

const soon = (rounds: Round[]) => `${(Math.min(...rounds.map((r) => r.back_ms)) / 1000).toFixed(2)} to ${s(Math.max(...rounds.map((r) => r.back_ms)), 2)}`;
const second = standby
  ? `The same Redis, clients and ways to die. A second machine does everything again beside the first one, and the gate gives it the first one's place. ${standby.rounds.length} losses, back ${soon(standby.rounds)} after the kill. ${none(standby.verdict)}. No client waited longer than ${s(standby.verdict.longest_wait_s * 1000, 2)} for an answer.`
  : "There is no run yet.";

const crowd = queued
  ? `With \`--turns queued\` the machine has the requests of all clients at once, in an order that a copy takes them in again. ${queued.rounds.length} losses, back ${range(queued.rounds.map((r) => r.back_ms))} after the kill. ${none(queued.verdict)}.${
      queuedFull ? `\n\nWith as much load as the gate lets through, the clients had ${n(queuedFull.answers_per_second)} answers in a second instead of ${n(full.answers_per_second)} with strict turns, in another run on another server. ${queuedFull.rounds.length} losses, back ${range(queuedFull.rounds.map((r) => r.back_ms))} after the kill, from points that were ${range(queuedFull.rounds.map((r) => r.point_age_ms))} old. ${none(queuedFull.verdict)}.` : ""
    }`
  : "There is no run yet.";

const o = orders.verdict;
const other = `**A shop in Node.js that keeps its orders in memory and calls a payment service**: ${orders.rounds.length} losses, ${n(o.confirmed ?? NaN)} orders confirmed, ${n(o.charges ?? NaN)} cards charged, ${o.charged_twice} charged twice, ${o.confirmed_and_not_stored} orders gone.

**Postgres 17 under pgbench, eight clients in the middle of transactions** (\`pgbench -N\`: without the updates that wait for each other):

${table(
  ["", "Losses", "Transactions pgbench counted", "Rows in the history table", "Clients cut off", "Back after", "Transactions per second", "without the gate"],
  Object.entries(postgres).map(([turns, { rounds, verdict: v, transactions_per_second: tps }]) => [
    `\`--turns ${turns}\``,
    rounds.length,
    n(v.pgbench_counted),
    n(v.history_holds),
    v.clients_aborted,
    range(rounds.map((r) => r.back_ms)),
    n(tps.gated),
    n(tps.direct),
  ]),
)}

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.`;

const v = visits?.verdict;
const brief = visits && v
  ? `A web server that closes each connection after one answer, as many do. Each visitor connects, is given the next number, and goes. ${n(v.visits)} visits, ${n(v.visits_per_second)} in a second, and ${visits.rounds.length} losses under them, back ${range(visits.rounds.map((r) => r.back_ms))} after the kill: ${n(v.number_given_twice)} numbers given twice, ${n(v.number_of_somebody_else)} given to somebody else, ${n(v.counted_and_not_told)} counted and never told, ${n(v.door_closed)} visitors turned away. The longest wait was ${s(v.longest_wait_ms)}.`
  : "There is no run yet.";

const servers = software
  ? `Each server is used as its image comes. ${software.clients} clients with a connection each have numbers counted up, and the machine is lost ${software.losses_each} times under them. Every answer has to be the next number, on the connection that was there from the start.

${table(
  ["Server", "Answers", "Back after", "Longest wait", "Needs `--cover`, because of"],
  software.results.map((r) => [r.software, r.ok ? n(r.answers ?? NaN) : `**failed**: ${r.why ?? "a wrong answer"}`, r.losses?.length ? range(r.losses.map((l) => l.back_ms)) : "", r.longest_wait_s === undefined ? "" : `${r.longest_wait_s.toFixed(1)} s`, r.because ?? ""]),
)}`
  : "There is no run yet.";

const broken = `${table(
  ["What was killed", "Clients", "Writes told", "Gone", "Doubled", "Longest wait"],
  faults.results.map(({ fault, clients, verdict: v }) => [fault, clients, n(v.acknowledged_writes), v.forgotten ?? "?", v.doubled, `${v.longest_wait_s.toFixed(1)} s`]),
)}

When the gate's machine and yours are both gone for good and nothing has the log, this is an ordinary restore: \`twincut start-over\` made both again at their old addresses in ${s(over.took_ms)}. Of ${n(over.keys_before)} keys, the ${n(over.keys_before - over.keys_after)} that were written after the newest point were gone.`;

const away = (r: { how: string }) => (r.how.includes("cut") ? "cut off from the network" : "killed");
const moved = `A Virtax cluster of ${workers.workers} workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](../live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

${table(
  ["What happened to the worker", "The machine was on", "It came back on", "after", "from a point that was"],
  workers.rounds.map((r) => [away(r), r.from, r.to, s(r.back_ms), `${s(r.point_age_ms)} old`]),
)}

Eight clients that never connect again: ${none(workers.verdict)}. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client. Virtax calls a worker dead after ${workers.dead_after_s} s here${workers.dead_after_s === 30 ? ", as it does unless you say otherwise" : ""}, and the copy does not wait for that.${
  workersStandby ? `\n\nWith a second machine on the third worker: ${workersStandby.rounds.length} losses, back ${soon(workersStandby.rounds)} after the kill, ${none(workersStandby.verdict)}.` : ""
}`;

const gateGone = gates
  ? `The same cluster. A small machine on another worker has the log, and we took the worker away that the gate was on. After the first time the gate and the machine are on one worker, and are lost together:

${table(
  ["What happened to the worker", "What was on it", "The gate came back on", "Clients had their answers again after"],
  gates.rounds.map((r) => [away(r), r.both ? "the gate and the machine" : "the gate", r.to, s(r.back_ms)]),
)}

Eight clients that never connect again: ${none(gates.verdict)}.`
  : "There is no run yet.";

const separately = separate
  ? `The containers above share a kernel, a processor and a cable. So we did it again with servers that share none of these: runners of GitHub in ${new Set(separate.servers.map((w) => w.place)).size} of its regions, each with a kernel of its own, in an encrypted network that the run makes for itself ([how](../live/servers.sh)). \`ctl\` has the control node and the storage pool, so every point goes there, and every copy comes from there:

${table(
  ["Server", "Region", "Processor", "Round trip to the others"],
  separate.servers.map((w) => [w.name, w.place, w.processor, Object.entries(w.round_trip_ms).map(([to, ms]) => `${to} ${ms.toFixed(0)} ms`).join(", ")]),
)}

Virtax calls a server dead after ${separate.dead_after_s} s here, as it does unless you say otherwise. In an earlier run three servers were reset instead, and one of them never started again, so here they are cut off. We took the server away that the machine was on:

${table(
  ["What happened to the server", "The machine was on", "It came back on", "after", "from a point that was"],
  separate.rounds.map((r) => [r.how, r.from, r.to, s(r.back_ms), `${s(r.point_age_ms)} old`]),
)}

Eight clients that never connect again: ${none(separate.verdict)}.${
      separateGates
        ? ` Then the one that the gate was on, with the log on another one:

${table(
  ["What happened to the server", "What was on it", "The gate came back on", "Clients had their answers again after"],
  separateGates.rounds.map((r) => [r.how, r.both ? "the gate and the machine" : "the gate", r.to, s(r.back_ms)]),
)}

Eight other clients: ${none(separateGates.verdict)}. A server that was powered off did not come back, and the next machine and gate were made without it.`
        : ""
    }`
  : "There is no run yet.";

const alone = inside
  ? `The same cluster again. The command that keeps the machine has ended, and what goes on with it is in the cluster as well. The clients are on one worker. We took the other two away in turn, with everything that was there:

${table(
  ["What happened to the worker", "What was on it", "All of it was back after"],
  inside.rounds.map((r) => [away(r), r.lost.join(", "), s(r.back_ms)]),
)}

The keeper at work was lost ${inside.rounds.filter((r) => r.lost.includes("the keeper at work")).length} times, and the other one went on. Eight clients that never connect again: ${none(inside.verdict)}.`
  : "There is no run yet.";

const w = rewind.verdict;
const back = `**Redis after \`FLUSHALL\`**: ${n(w.keys_before)} keys, then ${w.keys_after_flushall} that was written since. After \`twincut rewind\`, ${n(w.keys_after_rewind)} again, in ${s(w.took_ms)}.`;

const culprits = past
  ? `Among requests that eight clients send without a pause, somebody sets one key to a wrong value. \`twincut bisect\` gets a check that only knows what is wrong now. It lets copies live up to one moment after the other, ${past.beside} at a time, and names the request that made the difference:

${table(
  ["Requests to choose from", "Machines that lived up to one", "Found the right one after"],
  past.rounds.map((r) => [n(r.inputs), r.looks, s(r.took_ms)]),
)}

The machine that everybody uses went on meanwhile: ${none(past.verdict)}.`
  : "There is no run yet.";

const inFront = steppedIn.length
  ? `Redis is in use, and its clients are connected to it. Then \`keep --in-place\` puts a gate in front of it at the same address, and after that the machine is lost again and again. In the end \`unkeep\` gives it its address back. One client asks all the time, to see how long the step itself takes:

${table(
  ["", "Connections it took over", "Broken", "Longest wait of that client meanwhile", "Losses after that", "Back after", "Writes told", "Gone", "Doubled"],
  steppedIn.map((r) => [r.mirror ? "with `--mirror`" : `\`--turns ${r.turns}\``, r.stepped_in.met, r.verdict.breaks || r.verdict.broken, s(r.stepped_in.watched.longest_wait_ms), r.rounds.length, range(r.rounds.map((l) => l.back_ms)), n(r.verdict.acknowledged_writes), n(r.verdict.forgotten ?? NaN), n(r.verdict.doubled)]),
)}

The judge begins with the first answer, which the machine gave before there was a gate.`
  : "There is no run yet.";

const undone = healed.length
  ? `Eight clients ask Redis without a pause. Somebody gets a shell in the machine and gives one key another value. No request shows it, and every point taken after that has it too. \`audit\` finds between which two points it was. \`heal\` lets a machine from before it hear all that clients said since, and gives it the other one's place:

${table(
  ["Points to choose from", "Copies that were looked at", "The audit took", "It was narrowed down to", "Requests since the change", "Undone after", "Nothing was let in for"],
  healed.flatMap((h) => h.rounds).map((r) => [r.points, r.looks, s(r.audit_ms), s(r.between_ms), n(r.requests_since), s(r.heal_ms), `${n(r.pause_ms)} ms`]),
)}

The value was the old one again each time, in the machine and for clients, and a second audit found nothing. In between the machine was lost ${sum(healed.map((h) => h.losses))} times as well. ${healed.map((h) => none(h.verdict)).join("; and in the other run ")}.

In the last round of each run a client read the changed value before anyone undid it. That cannot be taken back, so \`heal\` refused, and the machine went on as it was.`
  : "There is no run yet.";

const ways = (["direct", "strict", "queued", "free", "strict-sync"] as const).filter((way) => speed.rows.some((r) => r.way === way));
const NAMES = { direct: "straight to Redis", strict: "through the gate", queued: "`--turns queued`", free: "`--turns free`", "strict-sync": "`--sync`" };
const of = (from: Speed, way: string, c: number, p = 1) => from.rows.find((r) => r.way === way && r.connections === c && r.pipeline === p);
const loads = (from: Speed) => from.rows.filter((r) => r.way === "direct").map((r) => [r.connections, r.pipeline] as const);
const rate = (from: Speed, way: string, c: number, p?: number) => { const row = of(from, way, c, p); return row ? n(row.requests_per_second) : ""; };
const load = (c: number, p: number) => `${c} connection${c > 1 ? "s" : ""}${p > 1 ? `, ${p} requests at a time` : ""}`;
const [one, eight] = [1, 8].map((c) => of(elsewhere, "strict", c)?.requests_per_second ?? NaN) as [number, number];
if (!(eight < one) || cores.worker !== elsewhere.worker || processors(speed) <= processors(elsewhere)) throw new Error("the results explain a slowdown that these runs do not show");
const with8 = (from: Cores, where: string) => from.rows.filter((r) => r.connections === 8 && r.where.includes(where));
const apart = (from: Cores, where: string) => n(middle(with8(from, where).map((r) => r.requests_per_second)));
const took = (from: Cores, where: string) => middle(with8(from, where).map((r) => r.guest_us_per_request));
const cost = `${table(
  ["Requests per second", ...ways.map((way) => NAMES[way])],
  [speed, elsewhere].flatMap((from) => loads(from).map(([c, p]) => [`${processors(from)} × ${processor(from)}, ${load(c, p)}`, ...ways.map((way) => rate(from, way, c, p))])),
)}

Each figure is the middle one of ${speed.rows[0]?.rounds.length} rounds, on virtual servers that have those processors for everything: Redis, the gate and whoever asks. One connection waits ${of(speed, "strict", 1)?.p50_ms.toFixed(2)} ms for an answer on the first instead of ${of(speed, "direct", 1)?.p50_ms.toFixed(2)} ms.

The second server has ${processors(elsewhere)} processors, and was measured with an older gate. There, eight connections together get less than one alone with strict turns. It is not the gate that is slow. With the gate and the machine on the same processor, eight connections get ${apart(cores, "one processor")} requests a second instead of ${apart(cores, "anywhere")} ([\`live/cores.ts\`](../live/cores.ts)). These servers are virtual themselves, and on that one, two machines that wake each other across processors take ${(took(cores, "anywhere") / took(cores, "one processor")).toFixed(0)} times as much processor time for each request. On ${processors(coresElsewhere)} processors of an ${processor(coresElsewhere)} it makes no difference (${apart(coresElsewhere, "one processor")} and ${apart(coresElsewhere, "anywhere")}). We have not measured on servers that are not virtual.`;

const short = ways.filter((way) => way !== "strict-sync");
const price = table(["Requests per second, Redis", ...short.map((way) => NAMES[way])], loads(speed).map(([c, p]) => [load(c, p), ...short.map((way) => rate(speed, way, c, p))]));

const both = [free, longFree];
const cameBack = both.map((f) => {
  const [had] = /(?<=: )the machine said.*/.exec(f.refused ?? "") ?? [];
  return f.refused ? `In a run planned for ${f.asked_for} losses it came back from ${f.recovered}. At the next one the race went another way (${had ? `\`${had}\`` : f.refused}). Every point was refused, and the clients got no more answers.` : `In a run of ${f.asked_for} losses it came back from all.`;
});
const refusals = `${cameBack.join(" ")} Of the ${n(sum(both.map((f) => f.verdict.acknowledged_writes)))} writes that clients were told of in both runs, ${sum(both.map((f) => f.verdict.lost))} were missing in a later answer and ${sum(both.map((f) => f.verdict.doubled))} doubled.${both.some((f) => f.refused) ? " Where no copy was let in, nobody could count them at the end." : ""}`;

const needed = controls
  ? `The same losses, once with the gate as it is and once with one that was built without the safeguard ([\`live/controls.ts\`](../live/controls.ts), and the patches in [\`gate/tests/broken\`](../gate/tests/broken)). Where one is missing, clients are told something wrong, or another safeguard stands in for it: then copies are refused that were good, and clients wait for longer or for ever, but hear nothing wrong. What was to come of each was said before the run, and the run fails if something else did.

${table(["Safeguard", "The machine was lost by", "What came of it without the safeguard", "Without it", "With it"], rows(controls.results))}`
  : "There is no run yet.";

// The first loss of the tour, with what the client was told right before and after it.
const lines = tour.scenes[0]?.lines ?? [];
const panic = lines.findIndex((l) => l.who === "operator");
const returned = lines.findIndex((l) => l.text.startsWith("BACK"));
const nextTo = (from: number, step: 1 | -1) => (step > 0 ? lines.slice(from) : lines.slice(0, from).reverse()).filter((l) => l.who === "client").slice(0, 2);
const shown = [...nextTo(panic, -1).reverse(), ...lines.slice(panic, returned + 1).filter((l) => l.who !== "client" || Number(l.text) > 0), ...nextTo(returned, 1)];
const tried = ["```", ...shown.map((l) => `${new Date(l.at).toISOString().slice(17, 23)}  ${l.who.padEnd(9)} ${l.text}`), "```"].join("\n");

const PAGES: Record<string, Record<string, string>> = {
  "README.md": { tried, summary, price },
  "docs/results.md": { from, redis, second, crowd, other, visits: brief, software: servers, broken, workers: moved, gates: gateGone, inside: alone, apart: separately, rewind: back, past: culprits, heal: undone, "in-place": inFront, controls: needed, cost, refusals },
};
for (const [page, blocks] of Object.entries(PAGES)) {
  const raw = fs.readFileSync(at(page), "utf8");
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  const before = raw.replaceAll("\r\n", "\n");
  let text = before;
  for (const [name, figures] of Object.entries(blocks)) {
    const [begin, end] = [`<!-- ${name} -->\n`, `\n<!-- /${name} -->`];
    const [a, b] = [text.indexOf(begin), text.indexOf(end)];
    if (a < 0 || b < a) throw new Error(`${page} has no place for ${name}`);
    text = text.slice(0, a + begin.length) + figures + text.slice(b);
  }
  if (!process.argv.includes("--check")) fs.writeFileSync(at(page), text.replaceAll("\n", eol));
  else if (text !== before) {
    console.error(`${page} says something else than evidence/live: run tsx live/report.ts`);
    process.exitCode = 1;
  }
}
