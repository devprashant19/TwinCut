// Visitors with a new connection for each visit. usage: visitors.mjs DOOR VISITORS VISITS-PER-SECOND STOP-FILE
import fs from "node:fs";
import http from "node:http";
import { performance } from "node:perf_hooks";
import { setInterval } from "node:timers";

const [door, visitors, rate, stop] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4]), process.argv[5]];
const began = performance.now();
const now = () => Math.round((performance.now() - began) * 10) / 10;
let over = false;
setInterval(() => (over ||= fs.existsSync(stop)), 200);

function ask(method, body) {
  return new Promise((resolve, reject) => {
    // Without an agent there is a connection for this request only, and the door closes it after the answer.
    const ask = http.request(`http://${door}/`, { agent: false, method, headers: { "content-length": Buffer.byteLength(body) } }, (answer) => {
      let text = "";
      answer.on("data", (d) => (text += d)).on("end", () => resolve(text)).on("error", reject);
    });
    ask.setTimeout(60_000, () => ask.destroy(new Error("no answer for a minute"))).on("error", reject).end(body);
  });
}

// Who came, the number they were given, when they asked and when they were told, in milliseconds.
const told = [];
const broken = [];
await Promise.all(
  Array.from({ length: visitors }, async (_, visitor) => {
    for (let n = 1; !over; n++) {
      const late = ((visitor + visitors * n) / rate) * 1000 - now();
      if (late > 0) await new Promise((r) => setTimeout(r, late));
      const [who, asked] = [`${visitor}.${n}`, now()];
      try {
        told.push([who, Number(await ask("POST", who)), asked, now()]);
      } catch (error) {
        broken.push([who, String(error), asked, now()]);
      }
    }
  }),
);
const seconds = now() / 1000;
console.log(JSON.stringify({ told, broken, seconds, list: JSON.parse(await ask("GET", "")) }));
process.exit(0);
