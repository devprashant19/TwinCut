/**
 * A trial to read. Redis runs in a machine with nothing on disk, eight clients never connect a second time, and the
 * machine is lost. What happened is written as a page, for the summary of a workflow if there is one.
 *
 *   live/install.sh && tsx live/try.ts [LOSS]     (kernel panic, hypervisor killed, removed, reset; all if none is named)
 */
import fs from "node:fs";
import { inWords } from "../apps/cli/src/keep.js";
import { Cloud, DEATHS, MIB, save, sleep, Watched, type Death } from "./cloud.js";

const CLIENTS = 8;
const WAYS: Record<Death, string> = {
  "kernel panic": "its kernel was made to panic: `echo c > /proc/sysrq-trigger`",
  "hypervisor killed": "the process that runs it was killed on the server: `kill -9`",
  removed: "it was stopped by force and removed from the cluster",
  reset: "it was reset: `echo b > /proc/sysrq-trigger`",
};
/** What a client wrote down when it was told an answer. Times are in seconds. */
interface Told { readonly ask: readonly string[]; readonly answer: unknown; readonly told: number }
interface Loss { readonly how: Death; readonly at: number; readonly point_at: number; readonly back_at: number }
interface Verdict { ok: boolean; acknowledged_writes: number; counted: number; lost: number; forgotten: number; doubled: number; broken: number; connections: number; longest_wait_s: number; wrong: object }

/** Where this commit is to be read. */
const source = `${process.env.GITHUB_SERVER_URL ?? "https://github.com"}/${process.env.GITHUB_REPOSITORY ?? "devprashant19/TwinCut"}/blob/${process.env.GITHUB_SHA ?? "main"}`;

const wanted = process.argv[2] ?? "";
const ways = DEATHS.filter((d) => d === wanted);
if (ways.length === 0) ways.push(...DEATHS);

const n = (x: number) => x.toLocaleString("en-US");
const clock = (ms: number) => new Date(ms).toISOString().slice(11, 23);
const table = (head: string[], rows: (string | number)[][]) => [head, head.map((_, i) => (i && rows.every((r) => /^[\d*]/.test(String(r[i]))) ? "---:" : "---")), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
const show = (page: string) => (process.env.GITHUB_STEP_SUMMARY ? fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, page + "\n") : console.log(page));

/** The longest time around a loss in which no client was told a number, the numbers on both sides, and what had been written since the point. */
function pause(history: readonly Told[], loss: Loss) {
  const numbers = history.filter((h) => h.ask[0] === "INCR" && h.told * 1000 > loss.at - 1000 && h.told * 1000 < loss.back_at + 1000);
  const gaps = numbers.slice(1).map((after, i) => ({ before: numbers[i]!, after, ms: (after.told - numbers[i]!.told) * 1000 }));
  const gap = gaps.reduce((a, b) => (b.ms > a.ms ? b : a));
  const since = history.filter((h) => ["INCR", "RPUSH", "SET"].includes(h.ask[0]!) && h.told * 1000 > loss.point_at && h.told <= gap.before.told).length;
  return { last: Number(gap.before.answer), next: Number(gap.after.answer), ms: Math.round(gap.ms), since };
}

function page(losses: readonly Loss[], history: readonly Told[], v: Verdict, steps: readonly (readonly [number, string, string])[]): string {
  const pauses = losses.map((l) => ({ ...l, ...pause(history, l) }));
  return `# ${v.ok ? `Redis was lost ${losses.length === 1 ? "once" : `${losses.length} times`}, and its clients saw a pause` : "The clients were told something wrong"}

This server had nothing of Virtax on it when the job began. Redis then ran in a microVM with nothing on disk. ${CLIENTS} clients each asked it for the next number and stored what they got, over one connection that they never open again. TwinCut took a point of the machine every four seconds. Then the machine was taken away:

${table(
  ["", "What was done to the machine", "The last number a client was told", "The next one", "Time between them", "The point it came back from", "Writes told after that point"],
  pauses.map((p, i) => [i + 1, WAYS[p.how], n(p.last), n(p.next), `${(p.ms / 1000).toFixed(1)} s`, `${((p.at - p.point_at) / 1000).toFixed(1)} s old`, `**${n(p.since)}**`]),
)}

An ordinary restore of the same points would have forgotten the writes in the last column, after the clients were told that they are stored, and broken every connection. Here is what became of them:

${table(
  ["What the clients were told", ""],
  [
    ["Writes that were acknowledged", n(v.acknowledged_writes)],
    ["of those, gone afterwards", `**${n(Math.max(v.lost, v.forgotten))}**`],
    ["Numbers given to two clients", `**${n(v.doubled)}**`],
    ["Connections broken", `**${v.broken}** of ${v.connections}`],
    ["Longest wait for an answer", `${v.longest_wait_s.toFixed(1)} s`],
  ],
)}

**${v.ok ? "Passed" : "Failed"}.** This was judged by [\`proof/check.py\`](${source}/proof/check.py) from what the clients wrote down. It knows nothing of TwinCut, and asks whether one server, asked every question once, could have given these answers.

## The first loss, step by step

${table(["Time (UTC)", "Who", "What"], steps.map(([at, who, what]) => [clock(at), who, what]))}
`;
}

const cloud = await Cloud.open("try");
let code = 1;
try {
  await cloud.machine("redis", "docker.io/library/redis:7.4-alpine", ["--", "redis-server", "--save", "", "--appendonly", "no", "--protected-mode", "no"]);
  const people = await cloud.machine("clients", "docker.io/library/python:3.12-alpine", ["sleep", "infinity"], { memory: 1024 * MIB });
  await cloud.put(people, { "/clients.py": "../proof/clients.py", "/check.py": "../proof/check.py" });
  const kept = await Watched.keep(cloud, "redis", { ports: [6379] }, { every: 4000, keep: 3 });
  const load = cloud.sh(people, `python3 -u /clients.py ${kept.address}:6379 --clients ${CLIENTS} --seconds 600 --stop /done --rate 150 --out /history.jsonl`);
  load.catch(() => undefined);
  await sleep(5000);

  const losses: Loss[] = [];
  for (const how of ways) {
    await sleep(1000 + Math.random() * 3000);
    const at = Date.now();
    console.log(`--- ${how}`);
    await cloud.lose("redis", how);
    const lost = await kept.next("lost", at);
    const back = await kept.next("recovered", at);
    losses.push({ how, at, point_at: lost.at - back.recovery.age, back_at: back.at });
    await kept.next("point", back.at);
  }
  await sleep(2000);
  await cloud.sh(people, "touch /done");
  console.log((await load).out);
  const checked = await cloud.sh(people, "python3 /check.py /history.jsonl");
  console.log(checked.out, checked.err);
  const verdict = JSON.parse(checked.out) as Verdict;
  const history = (await cloud.client.machine.fs.readText(people, "/history.jsonl")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Told).filter((h) => h.told).sort((a, b) => a.told - b.told);

  const [first] = losses as [Loss];
  const { last, next } = pause(history, first);
  const told = (number: number) => history.find((h) => h.ask[0] === "INCR" && h.answer === number)!.told * 1000;
  const steps = [
    ...kept.events.filter((e) => e.at > first.at - 5000 && e.at <= first.back_at).map((e) => [e.at, "keeper", inWords(e)] as const),
    [first.at, "you", WAYS[first.how]] as const,
    [told(last), "client", `is told ${n(last)}`] as const,
    [told(next), "client", `is told ${n(next)}, on the connection it had`] as const,
  ].sort((a, b) => a[0] - b[0]);
  save("try", { software: "redis 7.4, nothing on disk", losses: losses.map((l) => ({ ...l, ...pause(history, l) })), verdict });
  show(page(losses, history, verdict, steps));
  await kept.stop();
  code = verdict.ok ? 0 : 1;
} catch (error) {
  console.error(error);
  show(`# The trial did not get to its end\n\n\`\`\`\n${String(error)}\n\`\`\`\n\nThe log of the step above says what came before that.`);
} finally {
  await cloud.close();
}
process.exit(code);
