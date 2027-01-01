import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, type Client } from "virtax";
import { control, type Control } from "virtax/testing";
import { Keeper, Staff, type Made } from "@twincut/keeper";
import { keep, sameAs, takenOver } from "./keep.js";

const made: Made = {
  ports: [6379, 6380],
  services: [{ port: 5432, to: "10.0.0.9:5432" }],
  turns: "strict",
  patience: 1000,
  excuse: ["http-date"],
  cover: [{ port: 6379 }, { port: 6380, opening: 4 }],
  sync: false,
  mirror: true,
  memory: 512 << 20,
  address: "10.0.0.5",
  inPlace: false,
};

describe("options for a machine that has a gate", () => {
  it("compares only what somebody asks for, in any order", () => {
    sameAs(made, {}, "redis");
    sameAs(made, { cover: [] }, "redis");
    sameAs(made, { ports: [6380, 6379], cover: [{ port: 6379 }], turns: "strict", mirror: true, memory: 512 << 20, address: "10.0.0.5" }, "redis");
    sameAs({ ...made, sync: true, inPlace: true }, { ...made, sync: true, inPlace: true }, "redis");
  });

  it.each<[Partial<Made>, string]>([
    [{ ports: [6379] }, "--port 6379: it has 6379 6380"],
    [{ services: [{ port: 5432, to: "10.0.0.8:5432" }] }, "--service 5432=10.0.0.8:5432: it has 5432=10.0.0.9:5432"],
    [{ turns: "queued" }, "--turns queued: it has strict"],
    [{ patience: 50 }, "--patience 50: it has 1000"],
    [{ excuse: ["postgres-key"] }, "--excuse postgres-key: it has http-date"],
    [{ cover: [{ port: 6380 }] }, "--cover 6380: it has 6379"],
    [{ cover: [{ port: 6379, opening: 4 }] }, "--cover-opening 6379=4: it has 6380=4"],
    [{ sync: true }, "--sync: it was made without"],
    [{ inPlace: true }, "--in-place: it was made without"],
    [{ memory: 64 << 20 }, "--gate-memory 64: it has 512"],
    [{ address: "10.0.0.6" }, "--address 10.0.0.6: it has 10.0.0.5"],
  ])("says what differs: %o", (asked, line) => {
    expect(() => sameAs(made, asked, "redis")).toThrow(`\n  ${line}\nNothing was changed.`);
  });

  it("names all of them, and what to do", () => {
    expect(() => sameAs({ ...made, mirror: false, cover: [] }, { cover: [{ port: 6379 }], mirror: true }, "redis")).toThrow(/--cover 6379: it was made without\n {2}--mirror: it was made without\n[^]*twincut unkeep redis, then twincut keep redis/);
  });
});

describe("twincut keep", () => {
  let cloud: Control;
  let client: Client;
  let heard: string[];
  let state: string;
  let keeper: string | null;

  beforeEach(async () => {
    [heard, state, keeper] = [[], "live", null];
    cloud = await control({
      exec: ({ command }) => {
        const [what = "", point = ""] = command.slice(2);
        heard.push(what);
        if (what === "hold") keeper ??= point;
        if (what === "release" && keeper === point) keeper = null;
        if (what === "mark-end") points.push({ name: point, low: 0, ready: true });
        return { output: `${JSON.stringify({ state, why: null, held: 0, behind: 0, points, pinned: [], keeper, machine: "", log: { first: 0, end: 1, bytes: 0, limit: 1 }, second: null, asked: null })}\n` };
      },
    });
    const points: object[] = [];
    vi.stubEnv("VIRTAX_API", "127.0.0.1");
    vi.stubEnv("VIRTAX_API_KEY", "test");
    client = await connect();
    const network = (await client.network.create({ name: "n" })).id;
    const from = await client.image.oci("docker.io/library/redis:7.4-alpine");
    await client.machine.create({ name: "redis", from, devices: [client.machine.device.net({ network })] }, { wait: true });
    await Keeper.protect(client, "redis", { program: new Uint8Array(1), ports: [6379] });
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await client.close();
    await cloud.close();
  });

  it("refuses what the gate was not made with, and changes nothing", async () => {
    const before = (await client.machine.list()).map((m) => m.id);
    heard = [];
    await expect(keep("keep", ["redis", "--cover", "6379", "--mirror", "--port", "6379", "--every", "9"])).rejects.toThrow(/redis has a gate already[^]*--cover 6379: it was made without\n {2}--mirror: it was made without\nNothing/);
    expect(heard.filter((what) => what !== "status")).toEqual([]);
    expect((await client.machine.list()).map((m) => m.id)).toEqual(before);
  });

  it("says so when no keeper in the cluster comes to work", async () => {
    await expect(takenOver(client, "redis", 300)).rejects.toThrow(/nobody keeps redis.*twincut events redis/);
    const staff = new Staff(client, "redis", { program: new Uint8Array(1), words: [], api: "10.9.9.9", key: "k" });
    const made = await Keeper.resume(client, "redis", { staff, tell: (e) => e.what === "staffed" && made.stop() });
    await made.run();
    keeper = "somebody";
    await expect(takenOver(client, "redis", 300)).rejects.toThrow(/nobody keeps redis/);
    const [one] = (await client.machine.list()).filter((m) => m.name === "redis-keeper");
    keeper = String(one?.kind === "oci" && one.env["TWINCUT_KEEPER"]);
    await takenOver(client, "redis", 300);
  });

  it("does not begin again with a machine that was given up, and says what can be done", async () => {
    await (await Keeper.resume(client, "redis")).gate.giveUp("output byte 7 differs");
    state = "lost";
    heard = [];
    const said = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(await keep("keep", ["redis", "--port", "6379"])).toBe(1);
    expect(said.mock.calls.join()).toMatch(/GIVEN UP: output byte 7 differs\n.*--try-again/);
    expect(heard).not.toContain("lost");
    said.mockClear();
    expect(await keep("status", ["redis"])).toBe(1);
    expect(JSON.parse(String(said.mock.calls[0]))).toMatchObject({ state: "lost", given_up: "output byte 7 differs" });
    said.mockRestore();
  });
});
