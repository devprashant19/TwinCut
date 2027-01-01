// A door that counts who comes in: everyone who knocks gets the next number. It keeps them in memory and nowhere else.
import http from "node:http";

const visits = [];
http
  .createServer(async (ask, answer) => {
    let who = "";
    for await (const d of ask) who += d;
    answer.end(ask.method === "POST" ? String(visits.push(who)) : JSON.stringify(visits));
  })
  .listen(8080);
