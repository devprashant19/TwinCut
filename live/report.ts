/**
 * Writes the figures of the README from the saved runs in evidence/live, so that none of them is typed.
 *
 *   tsx live/report.ts           rewrites them
 *   tsx live/report.ts --check   fails when they are not what the runs say
 */
import fs from "node:fs";
import { rows, type Side } from "./safeguards.js";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
interface Run { run: string; commit: string; about?: { virtax: string; kernel: string } }
const read = <T>(name: string) => JSON.parse(fs.readFileSync(at(`evidence/live/${name}.json`), "utf8")) as T & Run;
const n = (x: number) => Math.round(x).toLocaleString("en-US");
const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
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

const strict = read<{ rounds: Round[]; verdict: Verdict; rate: number }>("rounds-strict");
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
  rounds: (Round & { from: string; to: string; fed_again: number })[];
  verdict: Verdict;
}
const workers = read<Workers>("workers");
interface Speed { worker: string; rows: { way: string; connections: number; pipeline: number; requests_per_second: number; p50_ms: number; rounds: number[] }[] }
const speed = read<Speed>("speed");
// The same on a server with another processor, from another run.
const elsewhere = read<Speed>("speed-elsewhere");
// The gate and the machine on two processors and on one.
interface Cores { worker: string; rows: { where: string; connections: number; requests_per_second: number; guest_us_per_request: number }[] }
const [cores, coresElsewhere] = [read<Cores>("cores"), read<Cores>("cores-elsewhere")];
const processor = (from: { worker: string }) => from.worker.replace(/^\d+ x /, "").replace(/\((R|TM)\)/g, "").replace(/ \d+-Core Processor/, "").replace("INTEL XEON PLATINUM", "Intel Xeon Platinum");

// Only once there was such a run.
const controls = fs.existsSync(at("evidence/live/controls.json")) ? read<{ results: Side[] }>("controls") : undefined;

const tour = read<{ scenes: { lines: { at: number; who: string; text: string }[] }[] }>("tour");

/** Some runs are from before the evidence said it itself. This is what live/install.sh installed at their commits. */
const INSTALLED: Record<string, string> = {
  "349969e667051458c20aa4a1c1dfc671ddbd4e63": "0.1.27",
  "54fe63a9a87a9b122724521bfa2ff7e5fbf5ecd6": "0.1.27",
  "66cb97cd3d43dccc5cfa183c93e2fb2099e73d1d": "0.1.27",
};
const virtax = (r: Run) => {
  const version = r.about?.virtax ?? INSTALLED[r.commit];
  if (!version) throw new Error(`${r.run} does not say with which Virtax it was`);
  return version;
};
const all: Run[] = [strict, full, plain, free, orders, postgres.strict, postgres.free, faults, workers, rewind, speed, tour, long, longFree, elsewhere, cores, coresElsewhere, ...(controls ? [controls] : [])];
const runs = [...new Set(all.map((r) => r.run))];
const histories = fs.readdirSync(at("evidence/live")).filter((f) => f.endsWith(".history.json.gz")).length;
const again = histories
  ? `\`python3 proof/check.py evidence/live/\` judges the ${histories} histories that are kept there once more, on any computer with Python.${all.every((r) => r.about) ? "" : " The older runs kept none."}`
  : "These runs are from before the histories were kept, so nobody can judge them again from here.";
const versions = [...new Set(all.map(virtax))].sort().join(" and ");
const from = `Every figure on this page is from ${runs.map((r) => `[run ${r.split("/").at(-1)}](${r})`).join(", ")}, on servers that were installed for it with Virtax ${versions}. What the Redis clients wrote down was judged by [\`proof/check.py\`](proof/check.py), which shares no code with the rest. ${again} [\`live/report.ts\`](live/report.ts) writes the figures here from the files in [\`evidence/live\`](evidence/live).`;
const worst = [...long.rounds].sort((a, b) => b.back_ms - a.back_ms)[0]!;
/** How many times as fast as it was written the log was gone through. */
const pace = (rounds: Round[]) => (sum(rounds.map((r) => r.point_age_ms)) / sum(rounds.map((r) => r.replay_ms))).toFixed(1).replace(/\.0$/, "");
const kinds = [...new Set(strict.rounds.map((r) => r.how))].join(", ");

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

From the moment the machine was killed until its clients had it back took ${range(strict.rounds.map((r) => r.back_ms))}. The points it came back from were ${range(strict.rounds.map((r) => r.point_age_ms))} old, and the copies went through the log ${pace(strict.rounds)} times as fast as it was written. More was written in the other column because no gate stood in the way ([what it costs](#what-it-does-not-do)).

**With as much load as the gate lets through**, the copy has more to catch up on. Here the same clients ask again as soon as they have an answer, and points are ${full.every_ms / 1000} s apart, as they are if you do not say otherwise:

${table(
  ["What was done", "The point was", "Back after", "of that, going through the log"],
  full.rounds.map((r) => [r.how, `${s(r.point_age_ms)} old`, s(r.back_ms), s(r.replay_ms)]),
)}

${n(full.verdict.acknowledged_writes)} writes told, ${full.verdict.forgotten} gone, ${full.verdict.doubled} doubled, ${full.verdict.broken} connections broken. The copies went through the log ${pace(full.rounds)} times as fast as it was written, and the longest wait for an answer was ${full.verdict.longest_wait_s.toFixed(1)} s. If that is too long, take points more often with \`--every\`.

**${long.rounds.length} times in a row.** In a run of its own, with at most ${long.rate} rounds of requests a second from each, eight clients kept their eight connections while the machine was lost ${long.rounds.length} times in the same four ways: ${n(long.verdict.acknowledged_writes)} writes told, ${long.verdict.forgotten} gone, ${long.verdict.doubled} doubled, ${long.verdict.broken} connections broken. Half of the losses were over within ${s(middle(long.rounds.map((r) => r.back_ms)))} of the kill, and the longest took ${s(worst.back_ms)}. No client waited longer than ${long.verdict.longest_wait_s.toFixed(1)} s for an answer.`;

const o = orders.verdict;
const other = `- **A shop in Node.js that keeps its orders in memory and calls a payment service**: ${orders.rounds.length} losses, ${n(o.confirmed ?? NaN)} orders confirmed, ${n(o.charges ?? NaN)} cards charged, ${o.charged_twice} charged twice, ${o.confirmed_and_not_stored} orders gone.
- **Postgres 17 under pgbench, eight clients in the middle of transactions** (\`pgbench -N\`: without the updates that wait for each other):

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

const broken = `${table(
  ["What was killed", "Clients", "Writes told", "Gone", "Doubled", "Longest wait"],
  faults.results.map(({ fault, clients, verdict: v }) => [fault, clients, n(v.acknowledged_writes), v.forgotten ?? "?", v.doubled, `${v.longest_wait_s.toFixed(1)} s`]),
)}

When the gate's machine and yours are both gone for good, no log is left, and this is an ordinary restore: \`twincut start-over\` made both again at their old addresses in ${s(over.took_ms)}. Of ${n(over.keys_before)} keys, the ${n(over.keys_before - over.keys_after)} that were written after the newest point were gone.`;

const x = workers.verdict;
const moved = `A Virtax cluster of ${workers.workers} workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

${table(
  ["What happened to the worker", "The machine was on", "It came back on", "after", "from a point that was"],
  workers.rounds.map((r) => [r.how.includes("cut") ? "cut off from the network" : "killed", r.from, r.to, s(r.back_ms), `${s(r.point_age_ms)} old`]),
)}

Eight clients that never connect again were told of ${n(x.acknowledged_writes)} writes: ${x.forgotten} gone, ${x.doubled} doubled, ${x.broken} connections broken. Nearly all of the wait is Virtax making sure. It lets nobody remove a machine from a silent worker before it calls that worker dead, after ${workers.dead_after_s} s in this cluster and 30 s unless you say otherwise. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client.`;

const w = rewind.verdict;
const back = `- **Redis after \`FLUSHALL\`**: ${n(w.keys_before)} keys, then ${w.keys_after_flushall} that was written since. After \`twincut rewind\`, ${n(w.keys_after_rewind)} again, in ${s(w.took_ms)}.`;

const ways = ["direct", "strict", "free", "strict-sync"];
const of = (from: Speed, way: string, c: number, p = 1) => from.rows.find((r) => r.way === way && r.connections === c && r.pipeline === p);
const loads = (from: Speed) => from.rows.filter((r) => r.way === "direct").map((r) => [r.connections, r.pipeline] as const);
const rate = (from: Speed, way: string, c: number, p?: number) => n(of(from, way, c, p)?.requests_per_second ?? NaN);
const [one, eight] = [1, 8].map((c) => of(elsewhere, "strict", c)?.requests_per_second ?? NaN) as [number, number];
if (!(eight < one) || processor(cores) !== processor(elsewhere)) throw new Error("the README explains a slowdown that these runs do not show");
const with8 = (from: Cores, where: string) => from.rows.filter((r) => r.connections === 8 && r.where.includes(where));
const apart = (from: Cores, where: string) => n(middle(with8(from, where).map((r) => r.requests_per_second)));
const took = (from: Cores, where: string) => middle(with8(from, where).map((r) => r.guest_us_per_request));
const cost = `${table(
  ["Requests per second", "straight to Redis", "through the gate", "`--turns free`", "`--sync`"],
  [speed, elsewhere].flatMap((from) => loads(from).map(([c, p]) => [`${processor(from)}, ${c} connection${c > 1 ? "s" : ""}${p > 1 ? `, ${p} requests at a time` : ""}`, ...ways.map((way) => rate(from, way, c, p))])),
)}

Each figure is the middle one of ${speed.rows[0]?.rounds.length} rounds, on virtual servers with two cores for everything. One connection waits ${of(speed, "strict", 1)?.p50_ms.toFixed(2)} ms for an answer on the first instead of ${of(speed, "direct", 1)?.p50_ms.toFixed(2)} ms.

On the second, eight connections together get less than one alone. It is not the gate that is slow there. With the gate and the machine on the same processor, eight connections get ${apart(cores, "one processor")} requests a second instead of ${apart(cores, "anywhere")} ([\`live/cores.ts\`](live/cores.ts)). These servers are virtual themselves, and on this one, two machines that wake each other across processors take ${(took(cores, "anywhere") / took(cores, "one processor")).toFixed(0)} times as much processor time for each request. On an ${processor(coresElsewhere)} it makes no difference (${apart(coresElsewhere, "one processor")} and ${apart(coresElsewhere, "anywhere")}). We have not measured on servers that are not virtual.`;

const both = [free, longFree];
const cameBack = both.map((f) => {
  const [had] = /(?<=: )the machine said.*/.exec(f.refused ?? "") ?? [];
  return f.refused ? `In a run planned for ${f.asked_for} losses it came back from ${f.recovered}. At the next one the race went another way (${had ? `\`${had}\`` : f.refused}). Every point was refused, and the clients got no more answers.` : `In a run of ${f.asked_for} losses it came back from all.`;
});
const refusals = `${cameBack.join(" ")} Of the ${n(sum(both.map((f) => f.verdict.acknowledged_writes)))} writes that clients were told of in both runs, ${sum(both.map((f) => f.verdict.lost))} were lost and ${sum(both.map((f) => f.verdict.doubled))} doubled.`;

const needed = controls
  ? `**What each safeguard is good for.** The same losses, once with the gate as it is and once with one that was built without the safeguard ([\`live/controls.ts\`](live/controls.ts), and the patches in [\`gate/tests/broken\`](gate/tests/broken)):

${table(["Safeguard", "The machine was lost by", "Without it", "With it"], rows(controls.results))}`
  : "";

const keeper = (tour.scenes[0]?.lines ?? []).filter((l) => l.who === "keeper");
const loss = keeper.findIndex((l) => l.text.startsWith("LOST"));
// The time in front of it is what `keep` adds.
const said = ["```", ...keeper.slice(loss - 1, loss + 2).map((l) => `${new Date(l.at).toISOString().slice(11, 23)} ${l.text}`), "```"].join("\n");

// The first loss of the tour, with what the client was told right before and after it.
const lines = tour.scenes[0]?.lines ?? [];
const panic = lines.findIndex((l) => l.who === "operator");
const returned = lines.findIndex((l) => l.text.startsWith("BACK"));
const nextTo = (from: number, step: 1 | -1) => (step > 0 ? lines.slice(from) : lines.slice(0, from).reverse()).filter((l) => l.who === "client").slice(0, 2);
const shown = [...nextTo(panic, -1).reverse(), ...lines.slice(panic, returned + 1).filter((l) => l.who !== "client" || Number(l.text) > 0), ...nextTo(returned, 1)];
const tried = ["```", ...shown.map((l) => `${l.who.padEnd(9)} ${l.text}`), "```"].join("\n");

const rawReadme = fs.readFileSync(at("README.md"), "utf8");
const eol = rawReadme.includes("\r\n") ? "\r\n" : "\n";
let text = rawReadme.replaceAll("\r\n", "\n");
const origNorm = text;
for (const [name, figures] of Object.entries({ from, redis, tried, said, other, broken, workers: moved, rewind: back, cost, refusals, controls: needed })) {
  const [begin, end] = [`<!-- ${name} -->\n`, `\n<!-- /${name} -->`];
  const [a, b] = [text.indexOf(begin), text.indexOf(end)];
  if (a < 0 || b < a) throw new Error(`README.md has no place for ${name}`);
  text = text.slice(0, a + begin.length) + figures + text.slice(b);
}
if (!process.argv.includes("--check")) fs.writeFileSync(at("README.md"), eol === "\r\n" ? text.replaceAll("\n", "\r\n") : text);
else if (text !== origNorm) {
  console.error("the README says something else than evidence/live: run tsx live/report.ts");
  process.exit(1);
}
