// The payment service. It is someone else's: nobody rewinds it, and it charges as often as it is asked.
import { randomUUID } from "node:crypto";
import http from "node:http";

const charges = [];
http
  .createServer(async (ask, answer) => {
    let body = "";
    for await (const d of ask) body += d;
    if (ask.method === "POST") {
      const charge = { ...JSON.parse(body), receipt: randomUUID() };
      charges.push(charge);
      await new Promise((r) => setTimeout(r, 15));
      answer.end(JSON.stringify({ receipt: charge.receipt }));
    } else {
      answer.end(JSON.stringify(charges));
    }
  })
  .listen(9000);
