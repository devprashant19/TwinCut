/** Do connections that are open follow a public port that is pointed at another machine? */
import { execFileSync } from "node:child_process";
import net from "node:net";
import { Cloud } from "./cloud.js";

const image = "docker.io/library/python:3.12-alpine";
const cloud = await Cloud.open("edge");
let code = 0;
const started = Date.now();
const say = (...words: unknown[]) => console.log("EDGE", ((Date.now() - started) / 1000).toFixed(3), ...words);
const ip = (m: { devices: readonly { kind: string }[] }) => (m.devices.find((d) => d.kind === "net") as unknown as { ip: string }).ip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
try {
  console.log(execFileSync("ssh", ["172.30.0.12", "systemctl status virtax-ingress --no-pager | head -12; ip -br a"], { encoding: "utf8" }));
  const a = await cloud.machine("a", image, ["sleep", "infinity"], { on: "one" });
  await cloud.put(a, { "/echo.py": "./edge-echo.py" });
  void cloud.sh(a, "python3 -u /echo.py 6000 > /a.log 2>&1", 600).catch(() => {});
  const port = await cloud.client.port.allocate({ range: "ports", protocol: "tcp", to: { machine: a, net: "eth0", port: 6000 } });
  say("port", port.address, port.port);
  await sleep(3000);
  const open = async (name: string, keepAlive: boolean) => {
    const s = net.connect({ host: port.address, port: port.port, noDelay: true, keepAlive, keepAliveInitialDelay: 1000 });
    s.on("data", (d) => say(name, "heard", JSON.stringify(d.toString())));
    for (const e of ["connect", "close", "error"]) s.on(e, (x?: Error) => say(name, e, x?.message ?? ""));
    s.write(`first of ${name}\n`);
    await sleep(1500);
    const at = (await cloud.sh(a, "tail -1 /a.log", 20)).out.trim();
    say(name, "is at", at);
    return { s, at };
  };
  for (const [name, unasked, speaks, keepalive] of [["speaks", false, true, false], ["listens", true, false, false], ["keepalive", true, false, true]] as const) {
    const b = await cloud.machine(`b-${name}`, image, ["sleep", "infinity"], { on: "two" });
    await cloud.put(b, { "/raw.py": "./edge-raw.py" });
    const { s, at } = await open(name, keepalive);
    void cloud.sh(b, `python3 -u /raw.py 6000 '${unasked ? at : "null"}' ${ip(b)} > /b.log 2>&1`, 60).catch((e) => say(String(e)));
    await sleep(2000);
    const t = Date.now();
    await cloud.client.port.point(port, { machine: b, net: "eth0", port: 6000 });
    say(name, "pointed at b in", Date.now() - t, "ms", Date.now() / 1000);
    if (speaks) for (let i = 0; i < 3; i++) { say(name, "says", i); s.write(`again ${i}\n`); await sleep(1000); }
    await sleep(8000);
    say(name, "b says\n" + (await cloud.sh(b, "cat /b.log", 20)).out);
    s.destroy();
    await cloud.client.port.point(port, { machine: a, net: "eth0", port: 6000 });
    await sleep(500);
  }
} catch (error) {
  console.error(error);
  code = 1;
}
await Promise.race([cloud.close(), sleep(20_000)]);
process.exit(code);
