import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, VirtaxError, type Arrival, type Client, type CreateMachine, type Machine, type NetworkId, type Waiting } from "virtax";
import { control, type Control, type FakeExec, type FakeRan } from "virtax/testing";
import { FOR, GATE_FOR, Keeper, startOver, unprotect, type KeeperEvent, type KeeperOptions } from "./testing.js";

/** Stands in for the gate's program: it keeps the rules a keeper has to follow and complains when one is broken. */
class FakeGate {
  state = "live";
  points: string[] = [];
  heard: string[] = [];
  /** Points, or point and pace, that this gate refuses. */
  refuses = new Set<string>();
  /** A request that this gate takes out at the next loss. */
  cut: string | null = null;
  /** Told how often the machine was lost so far. */
  atLoss: (losses: number) => void = () => undefined;
  private losses = 0;
  /** How long it takes a copy to answer, in milliseconds. */
  slow = 0;
  private holder: string | null = null;
  private since = 0;
  /** How long a keeper is taken to be at work after it last said so. */
  lease = Infinity;
  get keeper(): string | null {
    return Date.now() - this.since < this.lease ? this.holder : null;
  }
  set keeper(id: string | null) {
    this.holder = id;
    this.since = Date.now();
  }
  bytes = 0;
  constructor(private readonly addressTaken: () => Promise<boolean>) {}

  async exec({ command }: FakeExec): Promise<FakeRan> {
    const words = command.slice(2);
    if (words[0] === "watch") return { output: `${this.status()}\n` };
    if (words[0] !== "status" && words[0] !== "hold" && words[0] !== "release") this.heard.push(words.join(" ").replace(/ by \w{8}$/, ""));
    const error = await this.obey(words);
    return error ? { output: JSON.stringify({ error }), code: 1 } : { output: this.status() };
  }

  private async obey([what, point = "", ...more]: string[]): Promise<string | undefined> {
    switch (what) {
      case "mark-begin":
        return this.state === "live" ? undefined : "the machine is not live";
      case "mark-end":
        this.points.push(point);
        return undefined;
      case "forget":
        this.points = this.points.filter((p) => p !== point);
        return undefined;
      case "hold":
        if ((this.keeper ?? point) === point) this.keeper = point;
        return undefined;
      case "release":
        if (this.keeper === point) this.keeper = null;
        return undefined;
      case "lost":
        if (point && point !== (this.keeper ??= point)) return `keeper ${this.keeper} is at work`;
        this.state = "lost";
        this.atLoss(++this.losses);
        return undefined;
      case "rewind":
        this.state = "lost";
        return undefined;
      case "restored":
        if (more.at(-2) !== "by" || (this.keeper ??= more.at(-1)!) !== more.at(-1)) return `keeper ${this.keeper} is at work`;
        if (this.state !== "lost") return "the machine was not reported lost";
        if (!(await this.addressTaken())) return "nothing runs at the address";
        this.state = this.refuses.has(more[0] === "paced" ? `${point} paced` : point) ? "refused" : "live";
        if (this.slow > 0) {
          const after = this.state;
          this.state = "probing";
          setTimeout(() => this.state === "probing" && (this.state = after), this.slow);
        }
        return undefined;
      default:
        return undefined;
    }
  }

  status(): string {
    return JSON.stringify({
      state: this.state,
      why: this.state === "refused" ? "output byte 7 differs" : null,
      points: this.points.map((name) => ({ name, low: 0, ready: true })),
      log: { bytes: this.bytes, limit: 100 },
      keeper: this.keeper,
      cut: this.cut,
      recovery: {},
    });
  }
}

describe("keeper", () => {
  let cloud: Control;
  let client: Client;
  let gate: FakeGate;
  let net: NetworkId;
  let events: KeeperEvent[];
  const options: KeeperOptions = { every: 60_000, keep: 2, tell: (e) => void events.push(e) };
  const program = { program: new Uint8Array([1]), ports: [6379] };
  const named = (what: KeeperEvent["what"]) => events.filter((e) => e.what === what);
  const kept = async () => (await client.machine.list({ labels: { [FOR]: "redis" } }))[0];
  const emptyGate = () => new FakeGate(async () => (await kept()) !== undefined);

  beforeEach(async () => {
    events = [];
    gate = emptyGate();
    cloud = await control({ exec: (exec) => gate.exec(exec) });
    client = await connect({ endpoint: "127.0.0.1", apiKey: "test" });
    net = (await client.network.create({ name: "n" })).id;
    const from = await client.image.oci("docker.io/library/redis:7.4-alpine");
    await client.machine.create({ name: "redis", labels: { team: "a" }, from, devices: [client.machine.device.net({ network: net })] }, { wait: true });
  });
  afterEach(async () => {
    await client.close();
    await cloud.close();
  });

  const protect = () => Keeper.protect(client, "redis", program, options);
  const resume = () => Keeper.resume(client, "redis", options);
  const until = async (done: () => boolean | Promise<boolean>) => {
    for (const end = Date.now() + 5000; !(await done()); await new Promise((r) => setTimeout(r, 5))) if (Date.now() > end) throw new Error(`never: ${JSON.stringify(events)}`);
  };
  const during = async (keeper: Keeper, what: () => Promise<void>) => {
    const running = keeper.run();
    await what();
    keeper.stop();
    return running;
  };

  it("puts a gate in front of the machine and takes a point", async () => {
    await protect();
    expect(named("protected")).toHaveLength(1);
    expect(gate.points).toHaveLength(1);
    expect((await client.point.list({ labels: { [FOR]: "redis" } })).map((p) => p.name)).toEqual(gate.points);
    expect((await kept())?.labels).toEqual({ team: "a", [FOR]: "redis" });
  });

  it.each([
    ["is stopped", async (id: string) => void (await client.machine.stop(id as never, { force: true, wait: true }))],
    ["is removed", async (id: string) => {
      await client.machine.stop(id as never, { force: true, wait: true });
      await client.machine.remove(id as never);
    }],
    ["started again by itself", async () => void (gate.state = "suspect")],
  ])("brings the machine back at the same address when it %s", async (_, kill) => {
    const keeper = await protect();
    const before = await kept();
    await during(keeper, async () => {
      await kill(before!.id);
      await until(() => named("recovered").length === 1);
    });
    const after = await kept();
    expect(after?.id).not.toBe(before?.id);
    expect(after?.phase).toBe("running");
    expect(after?.labels).toEqual({ team: "a", [FOR]: "redis" });
    expect(after?.devices.find((d) => d.kind === "net")).toMatchObject({ ip: before?.devices.find((d) => d.kind === "net")?.ip });
    expect(gate.heard.filter((h) => !h.startsWith("mark") && !h.startsWith("forget"))).toEqual([expect.stringMatching(/^lost \w{8}$/), `restored ${gate.points[0]}`]);
  });

  const theGate = async () => (await client.machine.list({ labels: { [GATE_FOR]: "redis" } }))[0];

  it("keeps the gate on another worker than the machine, and a copy where the machine was", async () => {
    const keeper = await protect();
    expect([(await kept())?.on, (await theGate())?.on]).toEqual(["worker-1", "worker-2"]);
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
    expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to: "worker-1" } }]);
  });

  it("waits until the cluster gives up a worker that is gone, and goes on another one", async () => {
    const keeper = await protect();
    const machine = cloud.state["machines"].get((await kept())!.id);
    const [worker] = cloud.state["members"];
    // Nothing on that worker is ever heard of again. The cluster still calls it alive for a while.
    Object.defineProperty(machine, "phase", { get: () => (worker.health === "HEALTH_DEAD" ? "PHASE_STOPPED" : "PHASE_RUNNING"), set: () => undefined });
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("lost").length === 1);
      await new Promise((r) => setTimeout(r, 500));
      expect(events.map((e) => e.what)).toEqual(["protected", "point", "lost"]);
      worker.health = "HEALTH_DEAD";
      await until(() => named("recovered").length === 1);
    });
    expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to: "worker-2" } }]);
    expect((await kept())?.on).toBe("worker-2");
    // Both halves are on one worker now. The next loss takes them apart again.
    worker.health = "HEALTH_ALIVE";
    await during(await resume(), async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 2);
    });
    expect((await kept())?.on).toBe("worker-1");
  });

  it("says which request was taken out, before it brings the machine back", async () => {
    const keeper = await protect();
    gate.cut = "the machine died each time it had the request from 10.0.0.9:4000";
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
    expect(events.map((e) => e.what)).toEqual(expect.arrayContaining(["lost", "cut", "recovered"]));
    expect(named("cut")).toMatchObject([{ why: gate.cut }]);
  });

  it("tries every point again once a request was taken out that its copies died of", async () => {
    const keeper = await protect();
    const [point] = gate.points as [string];
    gate.refuses = new Set([point, `${point} paced`]);
    gate.atLoss = (losses) => {
      gate.cut = losses === 3 ? "the machine died each time it had the request from 10.0.0.9:4000" : null;
      if (gate.cut) gate.refuses.clear();
    };
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
    expect(gate.heard.filter((h) => h.startsWith("restored"))).toEqual([`restored ${point}`, `restored ${point} paced`, `restored ${point}`]);
    expect(named("cut")).toHaveLength(1);
    expect(named("given-up")).toHaveLength(0);
  });

  it("keeps the point it came back from while the machine may be dying again", async () => {
    const keeper = await protect();
    const [good] = gate.points as [string];
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1 && gate.points.length > 1);
    });
    for (let i = 0; i < 3; i++) await keeper.takePoint();
    expect(gate.points).toHaveLength(3);
    expect(gate.points[0]).toBe(good);
  });

  it.each(["at work", "alone"])("goes back to before a request when the keeper is %s", async (way) => {
    const keeper = await protect();
    const before = await kept();
    if (way === "alone") expect(await keeper.rewind("FLUSHALL")).toBe(true);
    else await during(keeper, async () => expect(await keeper.rewind("FLUSHALL")).toBe(true));
    expect(gate.heard.filter((h) => h.startsWith("re"))).toEqual([`rewind ${Buffer.from("FLUSHALL").toString("hex")}`, `restored ${gate.points[0]}`]);
    expect((await kept())?.id).not.toBe(before?.id);
  });

  it("does not wait for a copy that is lost before it caught up", async () => {
    const keeper = await protect();
    gate.slow = 60_000;
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => gate.state === "probing");
      gate.slow = 0;
      await client.machine.stop((await kept())!, { force: true, wait: true });
      await until(() => named("recovered").length === 1);
    });
    expect(named("refused")).toMatchObject([{ why: "the copy was lost before it caught up" }]);
  });

  it("lets one keeper work at a time, and another one take over", async () => {
    await protect();
    const keepers = [await resume(), await resume()];
    const running = keepers.map((k) => k.run());
    await until(() => gate.keeper !== null);
    gate.state = "suspect";
    await until(() => named("recovered").length === 1);
    expect(gate.heard.filter((h) => h.startsWith("lost"))).toEqual([`lost ${gate.keeper}`]);
    // The first one is gone: the gate has not heard from it for a while.
    const first = gate.keeper;
    keepers.find((k) => k["id"] === first)!.stop();
    await until(() => gate.keeper !== first && gate.keeper !== null);
    gate.state = "suspect";
    await until(() => named("recovered").length === 2);
    keepers.forEach((k) => k.stop());
    expect(await Promise.all(running)).toEqual(["stopped", "stopped"]);
    expect(named("lost")).toHaveLength(2);
  });

  it("leaves a rewind to the keeper that is at work elsewhere", async () => {
    await protect();
    const [elsewhere, here] = [await resume(), await resume()];
    await during(elsewhere, async () => {
      await until(() => gate.keeper !== null);
      expect(await here.rewind("FLUSHALL")).toBe(true);
    });
    expect(gate.heard.filter((h) => h.startsWith("lost"))).toEqual([`lost ${elsewhere["id"]}`]);
  });

  it("takes the next point early when the log fills up, or when no point is left", async () => {
    const keeper = await protect();
    await during(keeper, async () => {
      gate.bytes = 51;
      await until(() => named("point").length === 2);
      gate.bytes = 0;
      gate.points = [];
      await until(() => named("point").length === 3);
      await new Promise((r) => setTimeout(r, 1500));
    });
    expect(named("point")).toHaveLength(3);
  });

  it("puts a new gate in place of one that was never finished", async () => {
    const from = await client.image.oci("docker.io/library/alpine:3.20");
    const devices = [client.machine.device.net({ network: net })];
    const half = await client.machine.create({ name: "redis-gate", labels: { [GATE_FOR]: "redis" }, from, devices }, { wait: true });
    await protect();
    const gates = await client.machine.list({ labels: { [GATE_FOR]: "redis" } });
    expect(gates).toHaveLength(1);
    expect(gates[0]!.id).not.toBe("arrived" in half ? half.arrived.id : "");
    expect(gate.points).toHaveLength(1);
  });

  it("leaves a machine alone that someone paused", async () => {
    const keeper = await protect();
    await client.machine.pause((await kept())!, { wait: true });
    gate.state = "suspect";
    await during(keeper, () => new Promise((r) => setTimeout(r, 300)));
    expect(named("lost")).toHaveLength(0);
  });

  it("tries an older point, then the newest at the original pace, and gives up after that", async () => {
    const keeper = await protect();
    await keeper.takePoint();
    const [old, young] = gate.points as [string, string];
    gate.refuses = new Set([old, young]);
    gate.state = "suspect";
    await during(keeper, () => until(() => named("recovered").length === 1));
    expect(gate.heard.filter((h) => h.startsWith("restored"))).toEqual([`restored ${young}`, `restored ${old}`, `restored ${young} paced`]);

    gate.refuses = new Set([...gate.points, `${gate.points.at(-1)} paced`]);
    gate.state = "suspect";
    expect(await (await resume()).run()).toBe("given-up");
    expect(named("given-up")).toHaveLength(1);
  });

  it("keeps the newest points only, in the gate and in the cluster", async () => {
    const keeper = await protect();
    for (let i = 0; i < 4; i++) await keeper.takePoint();
    expect(gate.points).toHaveLength(2);
    expect((await client.point.list()).map((p) => p.name).sort()).toEqual([...gate.points].sort());
  });

  it("goes on where a keeper died, at whatever step of a recovery that was", async () => {
    await protect();
    for (const state of ["lost", "replaying", "refused"]) {
      events = [];
      gate.state = state;
      if (state === "lost") {
        const machine = await kept();
        await client.machine.stop(machine!, { force: true, wait: true });
        await client.machine.remove(machine!);
      }
      await during(await resume(), () => until(() => named("recovered").length === 1));
      expect((await kept())?.phase).toBe("running");
    }
  });

  it("leaves no copy's disk behind, and never touches the first one", async () => {
    await protect();
    const first = (await kept())!.devices.find((d) => d.kind === "block")!.disk;
    for (let i = 1; i <= 3; i++) {
      gate.state = "suspect";
      await during(await resume(), () => until(() => named("recovered").length === i));
    }
    const keeper = await resume();
    for (let i = 0; i < 2; i++) await keeper.takePoint();
    const needed = new Set([
      ...(await client.point.list()).flatMap((p) => Object.values(p.disks)),
      ...(await kept())!.devices.flatMap((d) => (d.kind === "block" ? [d.disk] : [])),
    ]);
    const there = (await client.disk.list({ labels: { [FOR]: "redis" } })).map((d) => d.id);
    expect(there.filter((d) => !needed.has(d))).toEqual([]);
    for (const disk of needed) await client.disk.get(disk);
    expect(named("refused")).toEqual([]);
    expect((await client.disk.get(first)).id).toBe(first);
  });

  it("starts over from the newest point when it is told to", async () => {
    await protect();
    gate.state = "refused";
    const before = (await kept())!.id;
    gate.state = "live";
    await startOver(client, "redis", program, options);
    expect((await kept())!.id).not.toBe(before);
    expect(named("protected")).toHaveLength(2);
  });

  it("starts over undisturbed when a keeper is started meanwhile", async () => {
    await protect();
    gate.state = "refused";
    gate.lease = 1500;
    const copy = client.disk.copy.bind(client.disk);
    const slow = vi.spyOn(client.disk, "copy").mockImplementationOnce(async (...args) => {
      await new Promise((r) => setTimeout(r, 3000));
      return copy(...args);
    });
    const over = startOver(client, "redis", program, options);
    await until(() => slow.mock.calls.length > 0);
    const other = await resume();
    const running = other.run().catch(() => "its gate is gone");
    await over;
    other.stop();
    await running;
    expect(named("lost")).toHaveLength(0);
    expect(named("protected")).toHaveLength(2);
    expect((await client.machine.list()).map((m) => [m.name, m.phase]).sort()).toEqual([["redis", "running"], ["redis-gate", "running"]]);
  }, 45_000);

  it("starts over with the same addresses when the gate was lost together with the machine", async () => {
    await protect();
    const [machine, door] = [(await kept())!, (await theGate())!];
    const ip = (m: typeof machine) => m.devices.find((d) => d.kind === "net")?.ip;
    for (const { id } of [machine, door]) {
      await client.machine.stop(id, { force: true, wait: true });
      await client.machine.remove(id, { disks: "all" });
    }
    gate = emptyGate();
    await startOver(client, "redis", program, options);
    const [after, again] = [(await kept())!, (await theGate())!];
    expect([ip(after), after.labels, after.phase]).toEqual([ip(machine), { team: "a", [FOR]: "redis" }, "running"]);
    expect([ip(again), again.id === door.id]).toEqual([ip(door), false]);
    expect((await client.point.list()).map((p) => p.name)).toEqual([gate.points.at(-1)]);
  });

  it("does not throw a machine away that runs, only because its gate is gone", async () => {
    await protect();
    const [machine, door] = [(await kept())!, (await theGate())!];
    await client.machine.stop(door, { force: true, wait: true });
    await client.machine.remove(door);
    await expect(startOver(client, "redis", program, options)).rejects.toThrow(/only its gate is gone/);
    expect((await kept())?.id).toBe(machine.id);
    await unprotect(client, "redis");
    expect((await client.machine.list()).map((m) => m.id)).toEqual([machine.id]);
  });

  it("puts a new gate in front of a machine that runs on, at the old address, when the gate's worker is gone", async () => {
    await protect();
    const [machine, door] = [(await kept())!, (await theGate())!];
    const ip = (m: typeof machine) => m.devices.find((d) => d.kind === "net")?.ip;
    const lost = cloud.state["machines"].get(door.id);
    Object.defineProperty(lost, "phase", { get: () => "PHASE_STOPPED", set: () => undefined });
    cloud.state["members"][1].health = "HEALTH_DEAD";
    gate = emptyGate();
    // It may have been the one that makes the disks from images.
    vi.spyOn(client.disk, "fromImage").mockRejectedValue(new Error("nobody makes it"));
    const image = client.image.oci.bind(client.image) as (from: unknown, ...more: unknown[]) => unknown;
    vi.spyOn(client.image, "oci").mockImplementation(((from: unknown, ...more: unknown[]) => (typeof from === "string" && from.includes("/") ? Promise.reject(new Error("nobody makes it")) : image(from, ...more))) as never);
    await protect();
    const again = (await theGate())!;
    expect([(await kept())?.id, ip(again), again.id === door.id, again.on]).toEqual([machine.id, ip(door), false, "worker-1"]);
    expect((await client.point.list()).map((p) => p.name)).toEqual(gate.points);
  });

  it("keeps the points and the address when a new gate cannot be made after starting over", async () => {
    await protect();
    const door = async () => (await client.machine.list({ labels: { [GATE_FOR]: "redis" } }))[0]?.devices.find((d) => d.kind === "net")?.ip;
    const address = await door();
    gate.state = "refused";
    const create = client.machine.create.bind(client.machine) as (...a: unknown[]) => unknown;
    const spy = vi.spyOn(client.machine, "create").mockImplementation(((...a: [{ name: string }]) => (a[0].name === "redis-gate" ? Promise.reject(new VirtaxError({ class: "exhausted", code: "no-room" })) : create(...a))) as never);
    await expect(startOver(client, "redis", program, options)).rejects.toThrow(/runs again, but without a gate.*Keep it once more/);
    expect(await kept()).toBeDefined();
    expect(await door()).toBeUndefined();
    expect(await client.point.list({ labels: { [FOR]: "redis" } })).toHaveLength(1);
    spy.mockRestore();
    gate = emptyGate();
    await protect();
    expect(await door()).toBe(address);
    expect((await client.point.list({ labels: { [FOR]: "redis" } })).map((p) => p.name)).toEqual(gate.points);
  });

  it("leaves no gate disk behind when the gate's machine cannot be made", async () => {
    const disks = () => client.disk.list({ labels: { [GATE_FOR]: "redis" } });
    const spy = vi.spyOn(client.machine, "create").mockRejectedValue(new VirtaxError({ class: "exhausted", code: "no-room" }));
    await expect(protect()).rejects.toThrow();
    expect(await disks()).toEqual([]);
    spy.mockRestore();
    await protect();
    expect(await disks()).toHaveLength(1);
    await unprotect(client, "redis");
    expect(await disks()).toEqual([]);
  });

  it("goes to a worker with room, and no further than the numbers say", async () => {
    const keeper = await protect();
    const [here] = cloud.state["members"];
    Object.assign(here, { memory_total: 1 << 30, memory_given: 1 << 30, overcommit: { times: 1 } });
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
    expect((await kept())?.on).toBe("worker-2");
  });

  const noRoom = () => new VirtaxError({ class: "exhausted", code: "no-room" });

  it("asks another worker when the first one has no room after all", async () => {
    const keeper = await protect();
    const create = vi.spyOn(client.machine, "create").mockImplementationOnce(() => Promise.reject(noRoom()));
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
    // It may take more than one try until the address is free.
    expect([...new Set(create.mock.calls.map(([{ on }]) => on))]).toEqual(["worker-1", "worker-2"]);
    expect(events.map((e) => e.what)).not.toContain("refused");
  });

  /** From now on no copy starts on these workers, whose processors are older. Says which ones were made there. */
  const older = (...workers: string[]) => {
    const made: string[] = [];
    const create = client.machine.create.bind(client.machine) as (options: CreateMachine, waiting?: Waiting) => Promise<Arrival>;
    const spy = vi.spyOn(client.machine, "create").mockImplementation((async (options: CreateMachine, waiting: Waiting) => {
      if (!workers.includes(options.on!)) return create(options, waiting);
      const { id } = (await create(options)) as unknown as Machine;
      made.push(id);
      Object.assign(cloud.state["machines"].get(id), { phase: "PHASE_STOPPED", waiting: "its worker could not start it, once since 00:43 UTC: processor 0: this host's processor lacks features the machine uses: leaf 0x7.0 Edx 0x3c14000; it is started again at 00:44 UTC" });
      return new Promise((_, reject) => waiting.signal!.addEventListener("abort", () => reject(waiting.signal!.reason as Error)));
    }) as never);
    return { spy, made };
  };

  it("goes to another worker when the processor of the first one is too old, and does not ask that one again", async () => {
    const keeper = await protect();
    const stop = vi.spyOn(client.machine, "stop");
    const { spy, made } = older("worker-1");
    await during(keeper, async () => {
      for (const losses of [1, 2]) {
        gate.state = "suspect";
        await until(() => named("recovered").length === losses);
      }
    });
    expect(spy.mock.calls.map(([{ on }]) => on).filter((on, i, all) => on !== all[i - 1])).toEqual(["worker-1", "worker-2"]);
    // The cluster removes none that is still wanted to run.
    expect(made).toHaveLength(1);
    expect(stop.mock.calls.map(([machine]) => machine)).toContain(made[0]);
    expect(named("recovered")).toMatchObject([{ recovery: { to: "worker-2" } }, { recovery: { to: "worker-2" } }]);
    expect(named("refused")).toEqual([]);
  });

  it("waits for a worker whose processor will do, and holds that against no point", async () => {
    const keeper = await protect();
    const [, other] = cloud.state["members"];
    other.health = "HEALTH_DEAD";
    older("worker-1");
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("waiting").length === 1);
      other.health = "HEALTH_ALIVE";
      await until(() => named("recovered").length === 1);
    });
    expect(named("waiting")).toMatchObject([{ why: expect.stringContaining("worker-1 cannot run it") as string }]);
    expect([...named("refused"), ...named("given-up")]).toEqual([]);
  });

  it("waits for a cluster without room, and holds that against no point", async () => {
    const keeper = await protect();
    const create = vi.spyOn(client.machine, "create").mockImplementation(() => Promise.reject(noRoom()));
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => create.mock.calls.length >= 9);
      create.mockRestore();
      await until(() => named("recovered").length === 1);
    });
    expect(named("waiting")).toHaveLength(1);
    expect([...named("refused"), ...named("given-up")]).toEqual([]);
    expect((await client.disk.list({ labels: { [FOR]: "redis" } })).length).toBeLessThan(4);
  });

  it("goes on when the cluster could not be asked for a while", async () => {
    const keeper = await protect();
    vi.spyOn(client.machine, "list").mockRejectedValueOnce(new VirtaxError({ class: "unavailable", code: "no-leader" }));
    await during(keeper, async () => {
      await until(() => named("waiting").length === 1);
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
  });

  it("lets the gate hear from it while the first point is taken", async () => {
    const ready = client.waitForReady.bind(client);
    vi.spyOn(client, "waitForReady").mockImplementationOnce((async (...args: Parameters<typeof ready>) => {
      await until(() => gate.keeper !== null);
      return ready(...args);
    }) as never);
    await protect();
    expect(named("point")).toHaveLength(1);
    expect(gate.keeper).toBeNull();
  });

  it("takes everything of its own away again", async () => {
    await protect();
    await unprotect(client, "redis");
    expect(await client.point.list()).toHaveLength(0);
    const machines = await client.machine.list();
    expect(machines.map((m) => [m.name, m.labels])).toEqual([["redis", { team: "a" }]]);
    expect((await client.disk.list()).filter((d) => d.labels && Object.keys(d.labels).some((l) => l.startsWith("twincut")))).toEqual([]);
  });

  it("leaves the machine alone that just came back when it cannot clean up", async () => {
    const keeper = await protect();
    vi.spyOn(client.disk, "list").mockRejectedValueOnce(new Error("control is busy"));
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
      await new Promise((r) => setTimeout(r, 300));
    });
    expect(gate.heard.filter((h) => h.startsWith("lost"))).toHaveLength(1);
    expect(named("refused")).toEqual([]);
  });

  it("keeps the new point when it cannot clean up the old one", async () => {
    const keeper = await Keeper.protect(client, "redis", program, { ...options, keep: 1 });
    vi.spyOn(client.disk, "list").mockRejectedValueOnce(new Error("control is busy"));
    const point = await keeper.takePoint();
    expect(gate.points).toEqual([point]);
    expect((await client.point.list()).map((p) => p.name)).toEqual([point]);
  });

  it("leaves the points of another keeper alone when it was held up while it cleaned up", async () => {
    await protect();
    gate.lease = 1000;
    const [slow, other] = [await resume(), await resume()];
    const list = client.point.list.bind(client.point);
    let running: Promise<unknown> | undefined;
    vi.spyOn(client.point, "list").mockImplementationOnce((async (...args: never[]) => {
      await new Promise((r) => setTimeout(r, 1500));
      const had = gate.points.length;
      running = other.run();
      await until(() => gate.points.length > had);
      return list(...args);
    }) as never);
    const first = slow.run();
    await until(() => running !== undefined && named("point").length >= 3);
    await new Promise((r) => setTimeout(r, 300));
    slow.stop();
    other.stop();
    await Promise.all([first, running]);
    const there = (await client.point.list()).map((p) => p.name);
    expect(gate.points.filter((p) => !there.includes(p))).toEqual([]);
  }, 20_000);

  it("leaves nothing behind when no point works, nor when the gate is taken away", async () => {
    const keeper = await protect();
    const disks = async () => (await client.disk.list({ labels: { [FOR]: "redis" } })).length;
    gate.refuses = new Set([...gate.points, `${gate.points[0]} paced`]);
    gate.state = "suspect";
    expect(await keeper.run()).toBe("given-up");
    expect([await kept(), await disks()]).toEqual([undefined, 0]);
    // What is left of the machine does not go by accident.
    await expect(unprotect(client, "redis")).rejects.toThrow(/its 1 points are all that is left of it/);
    expect(await client.point.list()).toHaveLength(1);
    await unprotect(client, "redis", { evenIfLost: true });
    expect(await client.point.list()).toEqual([]);
  });
});
