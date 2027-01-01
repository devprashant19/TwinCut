/**
 * A shop that holds its orders in memory and charges each one at a payment service it does not own.
 * The shop's machine dies again and again. Every order has to be confirmed once and charged once.
 *
 *   tsx live/orders.ts [ROUNDS]
 */
import type { NetState, OciMachine } from "virtax";
import { Cloud, DEATHS, History, MIB, save, sleep, Watched } from "./cloud.js";

interface Order {
  readonly id: number;
  readonly buyer: number;
  readonly n: number;
  readonly amount: number;
  readonly receipt: string;
}

/** Asked in the payment service's own machine. */
async function chargesOf(payments: OciMachine): Promise<string> {
  await cloud.sh(payments, "wget -qO /charges http://127.0.0.1:9000/charges");
  return cloud.client.machine.fs.readText(payments, "/charges");
}

const rounds = Number(process.argv[2] ?? 6);
const cloud = await Cloud.open("orders");
const deaths: object[] = [];
let code = 1;
try {
  const image = "docker.io/library/node:22-alpine";
  const net = (m: { devices: readonly { kind: string }[] }) => m.devices.find((d): d is NetState => d.kind === "net")!.ip;
  // Each machine waits for its program.
  const waits = (file: string) => ["sh", "-c", `until [ -e /ready ]; do sleep 0.1; done; exec node ${file}`];
  const payments = await cloud.machine("payments", image, waits("/payments.mjs"));
  await cloud.put(payments, { "/payments.mjs": "./shop/payments.mjs" });
  await cloud.sh(payments, "touch /ready");
  const people = await cloud.machine("buyers", image, ["sleep", "infinity"], { memory: 512 * MIB });
  await cloud.put(people, { "/buyers.mjs": "./shop/buyers.mjs" });
  // The shop reaches the payment service by name, and the name leads to the gate.
  const shop = await cloud.machine("shop", image, waits("/shop.mjs"), { memory: 512 * MIB, env: { PAYMENTS: "http://payments.internal:9000" } });
  await cloud.put(shop, { "/shop.mjs": "./shop/shop.mjs" });

  const service = { port: 9000, to: `${net(payments)}:9000` };
  const kept = await Watched.keep(cloud, "shop", { ports: [8080], services: [service], excuse: ["http-date"] }, { every: 4000, keep: 3 });
  await cloud.sh(shop, `echo "${kept.address} payments.internal" >>/etc/hosts; touch /ready`);
  await sleep(1500);
  await kept.next("point", Date.now());

  const load = cloud.sh(people, `node /buyers.mjs ${kept.address}:8080 8 ${rounds * 9} >/told.json`);
  await sleep(2000);
  for (let i = 0; i < rounds; i++) {
    const how = DEATHS[i % DEATHS.length]!;
    await sleep(1000 + Math.random() * 4000);
    const at = Date.now();
    console.log(`--- ${i + 1} of ${rounds}: ${how}`);
    await cloud.lose("shop", how);
    const { recovery, at: back } = await kept.next("recovered", at);
    deaths.push({ how, why: recovery.why, back_ms: back - at, point_age_ms: recovery.age, ...recovery.gate });
    await kept.next("point", at);
  }
  const { err } = await load;
  if (err) throw new Error(`the buyers ended early: ${err}`);
  const out = await cloud.client.machine.fs.readText(people, "/told.json");
  const { told, broken, list, longest_wait_ms } = JSON.parse(out) as { told: Order[]; broken: string[]; list: Order[]; longest_wait_ms: number };
  const charges = JSON.parse(await chargesOf(payments)) as { order: number; amount: number; receipt: string }[];

  const charged = new Map<number, number>();
  for (const c of charges) charged.set(c.order, (charged.get(c.order) ?? 0) + 1);
  const receipts = new Map(charges.map((c) => [c.order, c.receipt]));
  const stored = new Map(list.map((o) => [o.id, JSON.stringify(o)]));
  const verdict = {
    confirmed: told.length,
    stored: list.length,
    charges: charges.length,
    charged_twice: [...charged.values()].filter((n) => n > 1).length,
    confirmed_and_not_charged: told.filter((o) => !charged.has(o.id)).length,
    confirmed_twice: told.length - new Set(told.map((o) => o.id)).size,
    wrong_receipt: told.filter((o) => receipts.get(o.id) !== o.receipt).length,
    confirmed_and_not_stored: told.filter((o) => stored.get(o.id) !== JSON.stringify(o)).length,
    broken_connections: broken.length,
    longest_wait_ms,
  };
  console.log(verdict, broken.slice(0, 3));
  console.table(deaths);
  const { charged_twice, confirmed_and_not_charged, confirmed_twice, wrong_receipt, confirmed_and_not_stored, broken_connections } = verdict;
  const wrong = charged_twice + confirmed_and_not_charged + confirmed_twice + wrong_receipt + confirmed_and_not_stored + broken_connections;
  const right = wrong === 0 && told.length > 0 && list.length === charges.length;
  const history = History.of("orders 1", { told, broken, list, longest_wait_ms, charges });
  save("orders", { software: "node 22, orders in memory, payments elsewhere", rounds: deaths, verdict, history }, right ? undefined : "an order is not what its buyer was told");
  await kept.stop();
  code = right ? 0 : 1;
} catch (error) {
  console.error(error);
  save("orders", { asked_for: rounds, rounds: deaths, history: { none: "the buyers only say at their end what they were told" } }, error);
} finally {
  await cloud.close();
}
process.exit(code);
