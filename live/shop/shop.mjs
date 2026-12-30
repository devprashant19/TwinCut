// A shop that keeps everything in memory. An order is charged at the payment service before it is confirmed.
import http from "node:http";

const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
const orders = [];

function charge(order) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(order);
    const ask = http.request(`${process.env.PAYMENTS}/charges`, { agent, method: "POST", headers: { "content-length": Buffer.byteLength(body) } }, (answer) => {
      let text = "";
      answer.on("data", (d) => (text += d)).on("end", () => resolve(JSON.parse(text).receipt));
    });
    ask.on("error", reject).end(body);
  });
}

http
  .createServer(async (ask, answer) => {
    let body = "";
    for await (const d of ask) body += d;
    try {
      if (ask.method === "POST") {
        const order = { id: orders.length + 1, ...JSON.parse(body) };
        orders.push(order);
        order.receipt = await charge({ order: order.id, amount: order.amount });
        answer.writeHead(201, { "content-type": "application/json" }).end(JSON.stringify(order));
      } else {
        answer.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(orders));
      }
    } catch (error) {
      answer.writeHead(502).end(String(error));
    }
  })
  .listen(8080);
