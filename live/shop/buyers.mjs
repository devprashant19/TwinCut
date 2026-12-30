// Buyers that hold one connection each and never open another. usage: buyers.mjs SHOP BUYERS SECONDS
import http from "node:http";

const [shop, buyers, seconds] = [process.argv[2], Number(process.argv[3]), Number(process.argv[4])];
const until = Date.now() + seconds * 1000;
let longest = 0;

function ask(agent, method, path, body) {
  return new Promise((resolve, reject) => {
    const began = Date.now();
    const ask = http.request(`http://${shop}${path}`, { agent, method, headers: body ? { "content-length": Buffer.byteLength(body) } : {} }, (answer) => {
      let text = "";
      answer.on("data", (d) => (text += d)).on("end", () => {
        longest = Math.max(longest, Date.now() - began);
        resolve({ status: answer.statusCode, text, again: ask.reusedSocket });
      });
    });
    ask.on("error", reject).end(body);
  });
}

const told = [];
const broken = [];
await Promise.all(
  Array.from({ length: buyers }, async (_, buyer) => {
    const agent = new http.Agent({ keepAlive: true, maxSockets: 1 });
    for (let n = 1; Date.now() < until; n++) {
      try {
        const { status, text, again } = await ask(agent, "POST", "/orders", JSON.stringify({ buyer, n, amount: 100 * buyer + n }));
        if (status !== 201 || (n > 1 && !again)) throw new Error(`${status}, ${again ? "same" : "another"} connection: ${text}`);
        told.push(JSON.parse(text));
      } catch (error) {
        broken.push(`buyer ${buyer}, order ${n}: ${error}`);
        return;
      }
    }
  }),
);
const list = JSON.parse((await ask(new http.Agent(), "GET", "/orders")).text);
console.log(JSON.stringify({ told, broken, list, longest_wait_ms: longest }));
process.exit(0);
