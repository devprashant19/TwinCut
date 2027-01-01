/**
 * Postgres as it comes, and pgbench as it comes. The machine dies in the middle of open transactions.
 * pgbench gives up a client whose connection breaks, and it counts the transactions it was told of.
 * The history table has to hold exactly those. Before that, the same load runs without the gate, to
 * see what the gate costs.
 *
 *   tsx live/postgres.ts [ROUNDS] [strict|free]
 */
import type { NetState } from "virtax";
import { Cloud, DEATHS, History, MIB, save, sleep, Watched } from "./cloud.js";

const rounds = Number(process.argv[2] ?? 4);
const turns = process.argv[3] === "free" ? "free" : "strict";
const image = "docker.io/library/postgres:17-alpine";
const cloud = await Cloud.open("postgres");
const deaths: object[] = [];
let code = 1;
try {
  const people = await cloud.machine("pg-clients", image, ["sleep", "infinity"], { memory: 512 * MIB });
  const machine = await cloud.machine("postgres", image, ["--", "postgres", "-c", "shared_buffers=64MB"], { memory: 512 * MIB, env: { POSTGRES_HOST_AUTH_METHOD: "trust" } });
  let address = machine.devices.find((d): d is NetState => d.kind === "net")!.ip;
  const psql = async (sql: string) => {
    const r = await cloud.sh(people, `psql -h ${address} -U postgres -Atqc "${sql}"`);
    if (r.code !== 0) throw new Error(`${sql}: ${r.err}`);
    return r.out.trim();
  };
  for (let tries = 0; ; tries++) {
    const ready = await cloud.sh(people, `pg_isready -h ${address} -U postgres`);
    if (ready.code === 0 && (await psql("select 1").catch(() => "")) === "1") break;
    if (tries > 120) throw new Error("postgres did not come up");
    await sleep(500);
  }
  const bench = (seconds: number) => cloud.sh(people, `pgbench -h ${address} -U postgres -N -M prepared -c 8 -j 2 -T ${seconds} --failures-detailed postgres 2>&1`);
  const speed = (out: string) => Number(/tps = ([\d.]+)/.exec(out)?.[1] ?? NaN);
  const fill = async () => console.log((await cloud.sh(people, `pgbench -h ${address} -U postgres -i -s 5 -q postgres 2>&1 | tail -2`)).out);
  await fill();
  const direct = speed((await bench(15)).out);

  const kept = await Watched.keep(cloud, "postgres", { ports: [5432], excuse: ["postgres-key"], turns }, { every: 4000, keep: 3 });
  address = kept.address;
  await fill();
  const gated = speed((await bench(15)).out);
  await psql("truncate pgbench_history; update pgbench_accounts set abalance = 0 where abalance <> 0");
  console.log({ direct, gated });
  // A session with state that lives only in memory: a temporary table inside an open transaction.
  await cloud.sh(people, "mkfifo /ask; sh -c 'sleep 100000 >/ask' >/dev/null 2>&1 &");
  await cloud.sh(people, `sh -c 'psql -h ${address} -U postgres -Atq </ask >/told 2>&1' >/dev/null 2>&1 &`);
  await cloud.sh(people, `echo "begin; create temp table held(n int); insert into held values (41); select n from held;" >/ask`);
  await sleep(500);
  await kept.next("point", Date.now());

  const load = bench(rounds * 9);
  await sleep(2000);
  for (let i = 0; i < rounds; i++) {
    const how = DEATHS[i % DEATHS.length]!;
    await sleep(1000 + Math.random() * 4000);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how}`);
    await cloud.lose("postgres", how);
    const { recovery, at: back } = await kept.next("recovered", at);
    deaths.push({ how, why: recovery.why, back_ms: back - at, point_age_ms: recovery.age, ...recovery.gate });
    await kept.next("point", at);
  }
  const { out } = await load;
  console.log(out);
  await cloud.sh(people, `echo "update held set n = n + 1; select n from held; commit;" >/ask`);
  await sleep(500);
  const verdict = {
    pgbench_counted: Number(/actually processed: (\d+)/.exec(out)?.[1] ?? NaN),
    history_holds: Number(await psql("select count(*) from pgbench_history")),
    failed: Number(/failed transactions: (\d+)/.exec(out)?.[1] ?? NaN),
    clients_aborted: (out.match(/aborted|terminated|closed the connection/g) ?? []).length,
    accounts_match_history: (await psql("select (select sum(abalance) from pgbench_accounts) = (select sum(delta) from pgbench_history)")) === "t",
    open_transaction_told: (await cloud.sh(people, "cat /told")).out.trim().split("\n"),
  };
  console.log(verdict);
  console.table(deaths);
  const told = verdict.open_transaction_told.join();
  const right = verdict.pgbench_counted > 0 && verdict.pgbench_counted === verdict.history_holds && verdict.failed === 0 && verdict.clients_aborted === 0 && verdict.accounts_match_history && told === "41,42";
  const pairs = async (sql: string) => (await psql(sql)).split("\n").map((row) => row.split("|").map(Number));
  const history = History.of("pgbench 1", {
    pgbench: out,
    history: await pairs("select aid, delta from pgbench_history"),
    accounts: await pairs("select aid, abalance from pgbench_accounts where abalance <> 0"),
    open_transaction: verdict.open_transaction_told,
  });
  save(`postgres-${turns}`, { software: "postgres 17, pgbench -N -M prepared -c 8", turns, transactions_per_second: { direct, gated }, rounds: deaths, verdict, history }, right ? undefined : "the database does not hold what its clients were told");
  await kept.stop();
  code = right ? 0 : 1;
} catch (error) {
  console.error(error);
  save(`postgres-${turns}`, { turns, asked_for: rounds, rounds: deaths, history: { none: "pgbench only says at its end what it was told" } }, error);
} finally {
  await cloud.close();
}
process.exit(code);
