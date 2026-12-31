/**
 * Writes the figures of the README from the saved runs in evidence/live, so that none of them is typed.
 *
 *   tsx live/report.ts           rewrites them
 *   tsx live/report.ts --check   fails when they are not what the runs say
 */
import fs from "node:fs";

const at = (path: string) => new URL(`../${path}`, import.meta.url);
const read = <T>(name: string) => JSON.parse(fs.readFileSync(at(`evidence/live/${name}.json`), "utf8")) as T & { run: string; commit: string };
const n = (x: number) => Math.round(x).toLocaleString("en-US");
const s = (ms: number) => `${(ms / 1000).toFixed(1)} s`;
const range = (ms: number[]) => `${(Math.min(...ms) / 1000).toFixed(1)} to ${s(Math.max(...ms))}`;
const sum = (x: number[]) => x.reduce((a, b) => a + b, 0);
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
  down_ms: number;
  replay_ms: number;
  point_age_ms: number;
}

const strict = read<{ rounds: Round[]; verdict: Verdict }>("rounds-strict");
const plain = read<{ rounds: number; verdict: Verdict }>("plain");
const free = read<{ asked_for: number; recovered: number; refused?: string; verdict: Verdict }>("rounds-free");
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
const perSecond = (from: Speed, way: string, connections: number) => n(from.rows.find((r) => r.way === way && r.connections === connections && r.pipeline === 1)?.requests_per_second ?? NaN);
const processor = (from: Speed) => from.worker.replace(/^\d+ x /, "").replace(/\((R|TM)\)/g, "").replace(/ \d+-Core Processor/, "").replace("INTEL XEON PLATINUM", "Intel Xeon Platinum");

const tour = read<{ scenes: { lines: { who: string; text: string }[] }[] }>("tour");

const runs = [...new Set([strict, plain, free, orders, postgres.strict, postgres.free, faults, workers, rewind, speed, tour].map((r) => r.run))];
const from = `Every figure on this page is from ${runs.map((r) => `[run ${r.split("/").at(-1)}](${r})`).join(", ")}, on servers that were installed for it. What the Redis clients wrote down was judged by [\`proof/check.py\`](proof/check.py), which shares no code with the rest. [\`live/report.ts\`](live/report.ts) writes the figures here from the files in [\`evidence/live\`](evidence/live).`;
const kinds = [...new Set(strict.rounds.map((r) => r.how))].join(", ");

const redis = `Redis with nothing on disk, eight clients under load, killed ${strict.rounds.length} times in turn by: ${kinds}. Both columns start from points of the same kind, taken every four seconds.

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

The machine was away for ${range(strict.rounds.map((r) => r.down_ms))}, and the points it came back from were ${range(strict.rounds.map((r) => r.point_age_ms))} old. The copies went through the log ${Math.round(sum(strict.rounds.map((r) => r.point_age_ms)) / sum(strict.rounds.map((r) => r.replay_ms)))} times as fast as it was written, so the wait grows with the age of the point. More was written in the other column because no gate stood in the way ([what it costs](#what-it-does-not-do)).`;

const o = orders.verdict;
const other = `- **A shop in Node.js that keeps its orders in memory and calls a payment service**: ${orders.rounds.length} losses, ${n(o.confirmed ?? NaN)} orders confirmed, ${n(o.charges ?? NaN)} cards charged, ${o.charged_twice} charged twice, ${o.confirmed_and_not_stored} orders gone.
- **Postgres 17 under pgbench, eight clients in the middle of transactions** (\`pgbench -N\`: without the updates that wait for each other):

${table(
  ["", "Losses", "Transactions pgbench counted", "Rows in the history table", "Clients cut off", "Away for", "Transactions per second", "without the gate"],
  Object.entries(postgres).map(([turns, { rounds, verdict: v, transactions_per_second: tps }]) => [
    `\`--turns ${turns}\``,
    rounds.length,
    n(v.pgbench_counted),
    n(v.history_holds),
    v.clients_aborted,
    range(rounds.map((r) => r.down_ms)),
    n(tps.gated),
    n(tps.direct),
  ]),
)}

A transaction that had made a temporary table before the first loss was still open after the last one, and committed.`;

const broken = table(
  ["What was killed", "Clients", "Writes told", "Gone", "Doubled", "Longest wait"],
  faults.results.map(({ fault, clients, verdict: v }) => [fault, clients, n(v.acknowledged_writes), v.forgotten ?? "?", v.doubled, `${v.longest_wait_s.toFixed(1)} s`]),
);

const x = workers.verdict;
const moved = `A Virtax cluster of ${workers.workers} workers, with the machine and its gate kept apart. We took the worker away that the machine was on. The workers are containers on one server, each with an address, a disk and a system of its own ([how](live/cluster.sh)), so this shows what happens when a worker is lost, and not how fast a real network is:

${table(
  ["What happened to the worker", "The machine was on", "It came back on", "after", "from a point that was"],
  workers.rounds.map((r) => [r.how.includes("cut") ? "cut off from the network" : "killed", r.from, r.to, s(r.down_ms), `${s(r.point_age_ms)} old`]),
)}

Eight clients that never connect again were told of ${n(x.acknowledged_writes)} writes: ${x.forgotten} gone, ${x.doubled} doubled, ${x.broken} connections broken. Nearly all of the wait is Virtax making sure. It lets nobody remove a machine from a silent worker before it calls that worker dead, after ${workers.dead_after_s} s in this cluster and 30 s unless you say otherwise. A worker that was cut off lived on with the old machine meanwhile, and nothing of what that one still said reached a client.`;

const w = rewind.verdict;
const back = `- **Redis after \`FLUSHALL\`**: ${n(w.keys_before)} keys, then ${w.keys_after_flushall} that was written since. After \`twincut rewind\`, ${n(w.keys_after_rewind)} again, in ${s(w.took_ms)}.`;

const ways = ["direct", "strict", "free", "strict-sync"];
const loads = speed.rows.filter((r) => r.way === "direct").map((r) => [r.connections, r.pipeline] as const);
const cost = `${table(
  ["Requests per second", "straight to Redis", "through the gate", "`--turns free`", "`--sync`"],
  loads.map(([c, p]) => [
    `${c} connection${c > 1 ? "s" : ""}${p > 1 ? `, ${p} requests at a time` : ""}`,
    ...ways.map((way) => {
      const row = speed.rows.find((r) => r.way === way && r.connections === c && r.pipeline === p);
      return row ? n(row.requests_per_second) : "";
    }),
  ]),
)}

Each figure is the middle one of ${speed.rows[0]?.rounds.length} rounds, on a virtual server with two cores of an ${processor(speed)} for everything. The processor matters much: on an ${processor(elsewhere)} ([run ${elsewhere.run.split("/").at(-1)}](${elsewhere.run})), eight connections had ${perSecond(elsewhere, "strict", 8)} through the gate and ${perSecond(elsewhere, "free", 8)} with free turns, of ${perSecond(elsewhere, "direct", 8)}. One connection waits ${speed.rows.find((r) => r.way === "strict" && r.connections === 1)?.p50_ms.toFixed(2)} ms for an answer instead of ${speed.rows.find((r) => r.way === "direct" && r.connections === 1)?.p50_ms.toFixed(2)} ms.`;

const refusals = `it came back ${free.recovered} times out of ${free.recovered + (free.refused ? 1 : 0)}${free.refused ? " and then refused every point, as it should when answers differ" : ""}: ${n(free.verdict.acknowledged_writes)} writes told, ${free.verdict.lost} lost, ${free.verdict.doubled} doubled.`;

const keeper = (tour.scenes[0]?.lines ?? []).filter((l) => l.who === "keeper").map((l) => l.text);
const loss = keeper.findIndex((l) => l.startsWith("LOST"));
const said = ["```", ...keeper.slice(loss - 1, loss + 2), "```"].join("\n");

let text = fs.readFileSync(at("README.md"), "utf8");
for (const [name, figures] of Object.entries({ from, redis, said, other, broken, workers: moved, rewind: back, cost, refusals })) {
  const [begin, end] = [`<!-- ${name} -->\n`, `\n<!-- /${name} -->`];
  const [a, b] = [text.indexOf(begin), text.indexOf(end)];
  if (a < 0 || b < a) throw new Error(`README.md has no place for ${name}`);
  text = text.slice(0, a + begin.length) + figures + text.slice(b);
}
if (!process.argv.includes("--check")) fs.writeFileSync(at("README.md"), text);
else if (text !== fs.readFileSync(at("README.md"), "utf8")) {
  console.error("the README says something else than evidence/live: run tsx live/report.ts");
  process.exit(1);
}
