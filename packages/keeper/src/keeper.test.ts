import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { connect, VirtaxError, type Arrival, type Client, type CreateMachine, type DiskId, type Machine, type NetworkId, type OciMachine, type Waiting } from "virtax";
import { control, type Control, type FakeEntry, type FakeExec, type FakeRan } from "virtax/testing";
import { closeScenes, FACE, FOR, GATE_FOR, isKept, Keeper, Mirror, MIRROR_FOR, passes, Past, removeMachine, Room, SCENE_FOR, SECOND_FOR, SEED_FOR, KEEPER_FOR, Staff, startOver, unprotect, WAS, type Audit, type KeeperEvent, type KeeperOptions, type Lived, type Looked, type Moment } from "./testing.js";

/** How far the gate's clock is from the one here. */
const AHEAD = -1_000_000;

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
  /** Each segment takes this long to a copy and back, and so it goes through so few records of the log in a second. */
  far: { us: number; perSecond: number } | undefined;
  private copied = 0;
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
  /** Those that wait for a point. */
  held = 0;
  behind = 0;
  replayed = 0;
  /** Where the machine is that counts. */
  machine = "";
  second: { at: string; point: string; state: string; late: number } | null = null;
  secondWhy: string | null = null;
  /** Copies that were let speak: at which address, as whom, and whether to everybody. */
  masks: string[] = [];
  private expected = new Set<string>();
  /** What a point waits for before the gate counts it. */
  counts: Promise<void> = Promise.resolve();
  /** What happens before a command gets here, and to the answer once it has done its work. */
  beforehand: (command: string) => void = () => undefined;
  afterwards: (command: string) => void = () => undefined;
  asked: { number: number; what: string } | null = null;
  did: { number: number; why: string | null } | null = null;
  /** What a second machine says that the first one did not, when it is to get even. */
  odd: string | null = null;
  mirror: string | null = null;
  /** It is suspect, and that may pass. */
  passes = false;
  /** How far its log goes. */
  end = 100;
  /** Why it cannot write its log. */
  stuck: string | null = null;
  /** The mirror that has all that this gate ever passed on. */
  mirrorAt = "none";
  constructor(
    private readonly taken: (ip: string) => Promise<boolean>,
    private readonly files: { read(machine: string, path: string): Promise<string>; write(machine: string, path: string, text: string): Promise<unknown> },
    private readonly mirrors: () => Promise<number>,
  ) {}

  async exec({ command, machine }: FakeExec): Promise<FakeRan> {
    const words = command.slice(2);
    if (command[0] === "find" || command[0] === "touch" || command[0] === "sync") {
      this.tidied.push(command.join(" "));
      return { code: 0 };
    }
    if (command[1] === "mask") {
      if (!this.expected.has(words[3]!)) return { errors: "the gate was not told of it", code: 1 };
      this.masks.push(words.filter((w) => !w.startsWith("--") || w === "--open").slice(0, 2).join(" as ") + (words.includes("--open") ? " open" : ""));
      return { code: 0 };
    }
    const tool = await this.past(machine, command);
    if (tool) return tool;
    if (words[0] === "watch") return { output: `${this.status()}\n` };
    this.beforehand(words.join(" "));
    if (words[0] !== "status" && words[0] !== "hold" && words[0] !== "release") this.heard.push(words.join(" ").replace(/ by \w{8}$/, "").replace(/^(restored .*) at \S+$/, "$1"));
    const error = await this.obey(words);
    this.afterwards(words.join(" "));
    return error ? { output: JSON.stringify({ error }), code: 1 } : { output: this.status() };
  }

  /** What was looked after among the files next to the log. */
  readonly tidied: string[] = [];
  /** What came in, one a second. */
  inputs: string[] = [];
  /** How many of them each copy was told. */
  readonly told = new Map<string, number>();
  readonly runs: string[] = [];
  readonly pinned = new Set<string>();
  /** A copy says something else when it has less time than the machine had. */
  hurried = false;

  private input(i: number) {
    return i < this.inputs.length ? { lsn: i + 1, at: (i + 1) * 1000, connection: 7, from: "client", port: 6379, text: this.inputs[i]! } : null;
  }

  /** The program's other half: it cuts the log, and plays it inside of a copy. */
  private async past(machine: string, [program, what, ...words]: readonly string[]): Promise<FakeRan | undefined> {
    const value = (flag: string) => (words.includes(flag) ? words[words.indexOf(flag) + 1]! : undefined);
    const say = (said: object) => ({ output: JSON.stringify(said) });
    if (program === "cp") {
      await this.files.write(machine, words[0]!, await this.files.read(machine, what!));
      return { code: 0 };
    }
    switch (what) {
      case "slice": {
        const [text, at, since] = [value("--before"), value("--at"), value("--since")];
        const hears = Buffer.from(text ?? "", "hex").toString();
        const i = text ? this.inputs.findLastIndex((input) => input.includes(hears)) : at ? Number(at) - 1 : since ? this.inputs.findIndex((_, n) => (n + 1) * 1000 >= Number(since)) : this.inputs.length;
        if (i < 0) return { errors: "no request in the log holds that", code: 1 };
        await this.files.write(machine, value("--to")!, String(i));
        return say({ point: value("--from") ?? this.points.at(-1), next: this.input(i) });
      }
      case "inputs": {
        const [after, below, pick] = [Number(value("--after")), Number(value("--below") ?? Infinity), Number(value("--pick"))];
        const there = this.inputs.map((_, i) => this.input(i)!).filter((t) => t.lsn > after && t.lsn < below);
        const picked = there.length <= pick ? there : Array.from({ length: pick }, (_, i) => there[Math.floor(((i + 1) * there.length) / (pick + 1))]!);
        for (const [i, { lsn }] of picked.entries()) await this.files.write(machine, `${value("--to")!}${i}`, String(lsn - 1));
        return say({ count: there.length, first: there[0] ?? null, inputs: picked, points: picked.map(() => this.points.at(-1)) });
      }
      case "run":
        this.runs.push(words.join(" "));
        if (this.refuses.has(value("--inside")!)) return { errors: "output byte 7 differs", code: 1 };
        if (this.hurried && !words.includes("--paced")) return { errors: "output byte 7 differs", code: 1 };
        this.told.set(machine, Number(await this.files.read(machine, value("--log")!)));
        return say({ connections: 2, fed_again: 9 });
      default:
        return undefined;
    }
  }

  private async obey([what, point = "", ...more]: string[]): Promise<string | undefined> {
    if (this.stuck && !["status", "hold", "release"].includes(what!)) return `the log cannot be written: ${this.stuck}`;
    switch (what) {
      case "mark-begin":
        return this.state === "live" ? undefined : "the machine is not live";
      case "mark-end":
        await this.counts;
        this.points.push(point);
        this.held = 0;
        this.behind = 0;
        return undefined;
      case "forget":
        if (!this.pinned.has(point)) this.points = this.points.filter((p) => p !== point);
        return undefined;
      case "pin":
        if (!this.points.includes(point) && more[0] !== "0") return `there is no point ${point}`;
        this.pinned[more[0] === "0" ? "delete" : "add"](point);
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
      case "expect":
        this.expected.add(point);
        return undefined;
      case "follow":
        if (more.at(-2) !== "by" || more.at(-1) !== this.keeper) return `keeper ${this.keeper} is at work`;
        if (this.state !== "live") return "the machine is not live";
        if (!this.points.includes(point)) return `there is no point ${point}`;
        if (!(await this.taken(more[1]!))) return "nothing runs at the address";
        [this.second, this.secondWhy] = [{ at: more[1]!, point, state: "following", late: 3 }, null];
        return undefined;
      case "leave":
        if (point !== "by" || more[0] !== this.keeper) return `keeper ${this.keeper} is at work`;
        this.second = null;
        return undefined;
      case "take-over":
        this.state = "lost";
        if (!this.second) return "there is no second machine that keeps up";
        [this.machine, this.second, this.state] = [this.second.at, null, "live"];
        return undefined;
      case "ask":
        if (this.asked) return `the keeper was asked for something else, and is not done: ${this.asked.what}`;
        this.asked = { number: (this.did?.number ?? 0) + 1, what: [point, ...more].join(" ") };
        return undefined;
      case "did":
        if (more.at(-2) !== "by" || more.at(-1) !== this.keeper) return `keeper ${this.keeper} is at work`;
        if (this.asked?.number !== Number(point)) return `nobody asked for ${point}`;
        [this.asked, this.did] = [null, { number: Number(point), why: more.length > 2 ? Buffer.from(more[0]!, "hex").toString() : null }];
        return undefined;
      case "change-over": {
        if (more[0] !== "by" || more[1] !== this.keeper) return `keeper ${this.keeper} is at work`;
        if (this.state !== "live" || !this.second) return "there is no second machine that keeps up";
        const { at, point: from } = this.second;
        // It is there for a moment more.
        setTimeout(() => {
          this.second = null;
          if (this.odd) this.secondWhy = this.odd;
          else [this.machine, this.points] = [at, this.points.slice(0, this.points.indexOf(from) + 1)];
        }, 30);
        return undefined;
      }
      case "rewind":
        this.state = "lost";
        return undefined;
      case "mirror":
        if (more[0] !== "by" || more[1] !== this.keeper) return `keeper ${this.keeper} is at work`;
        if (point === "none" && (await this.mirrors()) > 0) throw new Error("a next gate would not know what this one says from now on");
        this.mirror = point === "none" ? "alone" : "whole";
        this.mirrorAt = point;
        return undefined;
      case "restored": {
        if (more.at(-2) !== "by" || (this.keeper ??= more.at(-1)!) !== more.at(-1)) return `keeper ${this.keeper} is at work`;
        if (this.state !== "lost" && this.state !== "refused") return "the machine was not reported lost";
        const at = more[more.indexOf("at") + 1]!;
        if (!this.expected.has(at)) return "the gate was not told of it";
        if (!(await this.taken(at))) return "nothing runs at the address";
        [this.machine, this.second] = [at, null];
        this.state = this.refuses.has(more[0] === "paced" ? `${point} paced` : point) ? "refused" : "live";
        if (this.slow > 0) {
          const after = this.state;
          const meanwhile = (this.state = this.far ? "replaying" : "probing");
          this.copied = Date.now();
          setTimeout(() => this.state === meanwhile && (this.state = after), this.slow);
        }
        return undefined;
      }
      default:
        return undefined;
    }
  }

  status(): string {
    return JSON.stringify({
      state: this.state,
      why: this.state === "refused" ? "output byte 7 differs" : null,
      passes: this.passes,
      points: this.points.map((name) => ({ name, low: 0, ready: true })),
      pinned: [...this.pinned],
      now: Date.now() + AHEAD,
      log: { first: 0, cursor: this.far ? ((Date.now() - this.copied) / 1000) * this.far.perSecond : 0, end: this.end, bytes: this.bytes, limit: 100, stuck: this.stuck },
      held: this.held,
      behind: this.behind,
      machine: this.machine,
      second: this.second,
      second_why: this.secondWhy,
      keeper: this.keeper,
      cut: this.cut,
      mirror: this.mirror,
      asked: this.asked,
      did: this.did,
      recovery: { replay_ms: this.replayed, down_ms: 12, round_trip_us: this.state === "replaying" ? (this.far?.us ?? null) : null },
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
  const redis = async () => (await client.machine.list({ name: "redis" }))[0];
  const count = async (label: string) => (await client.machine.list({ labels: { [label]: "redis" } })).length;
  const ipOf = (m?: Machine) => m?.devices.find((d) => d.kind === "net")?.ip;
  const emptyGate = () =>
    new FakeGate(
      async (ip) => (await client.machine.list()).some((m) => m.phase === "running" && ipOf(m) === ip),
      {
        read: (machine, path) => client.machine.fs.readText(machine as never, path),
        write: (machine, path, text) => client.machine.fs.write(machine as never, path, text),
      },
      () => count(MIRROR_FOR),
    );
  let answer: (exec: FakeExec, files: Map<string, FakeEntry>) => Promise<FakeRan>;

  beforeEach(async () => {
    events = [];
    gate = emptyGate();
    answer = (exec) => gate.exec(exec);
    cloud = await control({ exec: (exec, files) => answer(exec, files) });
    client = await connect({ endpoint: "127.0.0.1", apiKey: "test" });
    net = (await client.network.create({ name: "n" })).id;
    const from = await client.image.oci("docker.io/library/redis:7.4-alpine");
    await client.machine.create({ name: "redis", labels: { team: "a" }, from, devices: [client.machine.device.net({ network: net })] }, { wait: true });
    gate.machine = ipOf(await redis())!;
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
    try {
      await what();
    } finally {
      keeper.stop();
    }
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
    expect(gate.heard.filter((h) => !h.startsWith("mark") && !h.startsWith("forget"))).toEqual([expect.stringMatching(/^lost \w{8}$/), `expect ${ipOf(before)}`, `restored ${gate.points[0]}`]);
  });

  it("waits while the gate cannot write its log, and says so once", async () => {
    const keeper = await protect();
    await during(keeper, async () => {
      await until(() => gate.keeper !== null);
      [gate.stuck, gate.heard] = ["No space left on device (os error 28)", []];
      await client.machine.stop((await kept())!, { force: true, wait: true });
      await until(() => named("waiting").length === 1);
      await new Promise((r) => setTimeout(r, 1000));
      expect([gate.heard, named("lost")]).toEqual([[], []]);
      gate.stuck = null;
      await until(() => named("recovered").length === 1);
    });
    expect(named("waiting")).toMatchObject([{ why: "the gate's log cannot be written: No space left on device (os error 28)" }]);
  });

  it("goes on with a recovery that the gate could not write down at first", async () => {
    const keeper = await protect();
    await during(keeper, async () => {
      const exec = client.machine.exec.bind(client.machine);
      for (const what of ["lost", "restored"]) {
        const asked = vi.spyOn(client.machine, "exec").mockImplementation(async (machine, words, how) => {
          if (words[2] === what) {
            asked.mockRestore();
            gate.stuck = "Input/output error (os error 5)";
            setTimeout(() => (gate.stuck = null), 100);
          }
          return exec(machine, words, how);
        });
        const before = named("recovered").length;
        gate.state = "suspect";
        await until(() => named("recovered").length > before);
      }
    });
    expect([named("waiting").length, named("refused"), named("given-up")]).toEqual([2, [], []]);
  });

  const theGate = async () => (await client.machine.list({ labels: { [GATE_FOR]: "redis" } }))[0];

  it("queues requests only for a machine with one processor that asks no services", async () => {
    const queued = { program: new Uint8Array(1), ports: [6379], turns: "queued" } as const;
    const from = await client.image.oci("docker.io/library/redis:7.4-alpine");
    await client.machine.create({ name: "wide", cpus: 2, from, devices: [client.machine.device.net({ network: net })] }, { wait: true });
    await expect(Keeper.protect(client, "wide", queued)).rejects.toThrow("wide has 2 processors");
    await expect(Keeper.protect(client, "redis", { ...queued, services: [{ port: 9001, to: "10.0.0.9:80" }] })).rejects.toThrow("use strict turns");
    expect(await theGate()).toBeUndefined();
  });

  it("keeps the gate on another worker than the machine, and a copy where the machine was", async () => {
    const keeper = await protect();
    expect([(await kept())?.on, (await theGate())?.on]).toEqual(["worker-1", "worker-2"]);
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1);
    });
    expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to: "worker-1" } }]);
  });

  describe("when a copy is far from the gate", () => {
    const lose = async (far: { us: number; perSecond: number }, then: () => Promise<void>) => {
      const keeper = await protect();
      await during(keeper, async () => {
        Object.assign(gate, { slow: 60_000, far, state: "suspect" });
        await then();
      });
    };

    it("makes one beside the gate instead, from the same point, and goes there first from then on", async () => {
      await lose({ us: 31_000, perSecond: 3 }, async () => {
        await until(() => named("too-far").length === 1);
        gate.slow = 0;
        await until(() => named("recovered").length === 1);
        gate.state = "suspect";
        await until(() => named("recovered").length === 2);
      });
      expect(named("too-far")).toMatchObject([{ worker: "worker-1", round_trip_ms: 31 }]);
      expect(named("refused")).toEqual([]);
      expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to: "worker-2" } }, { recovery: { to: "worker-2" } }]);
    });

    it.each([
      ["it is nearly done", { us: 31_000, perSecond: 30 }],
      ["its own work is what takes long", { us: 200, perSecond: 3 }],
    ])("leaves it there when %s", async (_, far) => {
      await lose(far, async () => {
        await until(() => gate.state === "replaying");
        await new Promise((r) => setTimeout(r, 1500));
        gate.state = "live";
        await until(() => named("recovered").length === 1);
      });
      expect(named("too-far")).toEqual([]);
    });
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

  describe("when a worker says nothing any more, and the cluster still calls it alive", () => {
    const third = () => {
      const { members } = cloud.state;
      members.push({ ...members[1], node: { worker: { name: "worker-3", at: "10.0.0.13" } } });
    };
    /** Nothing on it can be stopped or removed before the cluster gives it up. */
    const silence = async () => {
      const machine = cloud.state["machines"].get((await kept())!.id);
      const [worker] = cloud.state["members"];
      Object.defineProperty(machine, "phase", { get: () => (worker.health === "HEALTH_DEAD" ? "PHASE_STOPPED" : "PHASE_RUNNING"), set: () => undefined });
      gate.state = "suspect";
      return worker;
    };

    it.each([
      ["a third one", 3, "worker-3"],
      ["the one with the gate, if there is no other", 2, "worker-2"],
    ])("goes on with %s at a new address, and speaks to others only once nothing is left of the first machine", async (_, workers, to) => {
      if (workers === 3) third();
      const keeper = await protect();
      expect([(await kept())?.on, (await theGate())?.on]).toEqual(["worker-1", "worker-2"]);
      const first = (await kept())!;
      await during(keeper, async () => {
        const worker = await silence();
        await until(() => named("recovered").length === 1);
        expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to, point: gate.points[0] } }]);
        const copy = (await client.machine.list({ labels: { [FACE]: ipOf(first)! } }))[0]!;
        expect([copy.name, copy.on, gate.machine === ipOf(copy), ipOf(copy) === ipOf(first)]).toEqual(["redis", to, true, false]);
        expect(gate.masks).toEqual([`${ipOf(first)} as ${ipOf(copy)}`]);
        // It is kept like any other, and the next point knows its address.
        await until(() => named("point").length === 2);
        expect(gate.masks).toHaveLength(1);
        worker.health = "HEALTH_DEAD";
        await until(() => gate.masks.includes(`${ipOf(first)} as ${ipOf(copy)} open`));
        expect((await client.machine.list({ labels: { [FOR]: "redis" } })).map((m) => m.id)).toEqual([copy.id]);
      });
      expect(named("lost")).toHaveLength(1);
    });

    it.each([
      ["is refused", () => gate.refuses.add(gate.points.at(-1)!), () => undefined],
      ["is too far from the gate", () => void Object.assign(gate, { slow: 60_000, far: { us: 31_000, perSecond: 3 } }), () => void (gate.slow = 0)],
    ])("does not go back to that worker when its first copy %s", async (_, before, then) => {
      third();
      await during(await protect(), async () => {
        before();
        await silence();
        await until(() => named("refused").length + named("too-far").length === 1);
        then();
        await until(() => named("recovered").length === 1);
      });
      expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to: expect.not.stringMatching("worker-1") } }]);
    });

    it("does not wait for a copy whose worker is lost before it runs", async () => {
      third();
      await during(await protect(), async () => {
        const create = client.machine.create.bind(client.machine);
        const made = vi.spyOn(client.machine, "create").mockImplementationOnce(async (spec, options) => {
          const arrival = await create(spec, options as never);
          cloud.state["members"].at(-1).health = "HEALTH_DEAD";
          // Its worker would have to say that it runs.
          await new Promise((_, no) => options?.signal?.addEventListener("abort", () => no(new Error("called off"))));
          return arrival as never;
        });
        await silence();
        await until(() => named("recovered").length === 1);
        made.mockRestore();
      });
      expect(named("refused")).toEqual([]);
      expect(named("recovered")).toMatchObject([{ recovery: { from: "worker-1", to: "worker-2" } }]);
    });

    it("comes back once more while the first machine is still there", async () => {
      third();
      await during(await protect(), async () => {
        const first = await silence();
        await until(() => named("recovered").length === 1 && named("point").length === 2);
        gate.state = "suspect";
        await until(() => named("recovered").length === 2);
        // Its own address was free at once, and nobody needs the first one's.
        expect(gate.masks.filter((m) => !m.endsWith("open")).length).toBeLessThanOrEqual(2);
        first.health = "HEALTH_DEAD";
        await until(async () => (await client.machine.list({ labels: { [FOR]: "redis" } })).length === 1);
      });
      expect([...named("refused"), ...named("given-up")]).toEqual([]);
    });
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

  it.each([
    ["clients wait for one", () => void (gate.held = 1)],
    ["a copy would have too much to catch up with", () => void (gate.behind = 6_000)],
  ])("takes the next point early when %s", async (_, load) => {
    await during(await protect(), async () => {
      load();
      await until(() => named("point").length === 2);
      await new Promise((r) => setTimeout(r, 1200));
    });
    expect(named("point")).toHaveLength(2);
  });

  it("learns from a recovery how fast a copy catches up", async () => {
    const keeper = await protect();
    gate.behind = 4_000;
    gate.replayed = 400;
    await during(keeper, async () => {
      gate.state = "suspect";
      await until(() => named("recovered").length === 1 && named("point").length === 2);
      // Ten times faster than the machine was: so much more may come together before the next point.
      gate.behind = 20_000;
      await new Promise((r) => setTimeout(r, 1500));
      expect(named("point")).toHaveLength(2);
      gate.behind = 40_000;
      await until(() => named("point").length === 3);
    });
  });

  it("keeps a point that the gate counts, when it only did not hear so", async () => {
    const keeper = await protect();
    gate.afterwards = (command) => {
      if (command.startsWith("mark-end")) throw new Error("the way to the gate broke");
    };
    const name = await keeper.takePoint();
    expect(gate.points).toHaveLength(2);
    expect(gate.points[1]).toBe(name);
    expect((await client.point.list({ labels: { [FOR]: "redis" } })).map((p) => p.name)).toContain(name);
  });

  it("does not take the point that is under way for an old one", async () => {
    const keeper = await protect();
    let count = () => {};
    gate.counts = new Promise((r) => (count = r));
    const taking = keeper.takePoint();
    const points = () => client.point.list({ labels: { [FOR]: "redis" } });
    await until(async () => (await points()).length === 2);
    await keeper["prune"]();
    expect(await points()).toHaveLength(2);
    count();
    await taking;
    expect(gate.points).toHaveLength(2);
  });

  it("tells the gate which answers have to wait for a point", async () => {
    await Keeper.protect(client, "redis", { ...program, cover: [{ port: 6379, opening: 3 }, { port: 9001 }] }, options);
    const run = await client.machine.fs.readText((await theGate())!, "/twincut/run");
    expect(run).toContain("--cover-opening 6379=3 --cover 9001");
  });

  it("knows what a gate was made with", async () => {
    await protect();
    const [address, memory] = [ipOf(await theGate())!, 512 << 20];
    const plain = { ports: [6379], services: [], turns: "strict", patience: 1000, excuse: [], cover: [], sync: false, mirror: false, memory, address, inPlace: false };
    const made = async () => (await resume()).gate.made();
    expect(await made()).toEqual(plain);
    await unprotect(client, "redis");
    gate = emptyGate();
    const asked = {
      ports: [6379, 6380],
      services: [{ port: 5432, to: "10.0.0.9:5433" }],
      patience: 250,
      excuse: ["http-date", "id: *8"],
      cover: [{ port: 6379 }, { port: 5432, opening: 4 }],
      sync: true,
      mirror: true,
      memory: 256 << 20,
      address: "10.232.0.99",
    };
    await Keeper.protect(client, "redis", { ...program, ...asked }, options);
    expect(await made()).toEqual({ ...plain, ...asked });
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

  it("leaves the machine as it is while there is no point to go back to, and goes on with it once it is well", async () => {
    const keeper = await protect();
    const before = (await kept())!.id;
    [gate.points, gate.state, gate.passes] = [[], "suspect", true];
    await during(keeper, async () => {
      await until(() => named("too-early").length === 1);
      await new Promise((r) => setTimeout(r, 500));
      expect([named("lost"), named("too-early").length, gate.points]).toEqual([[], 1, []]);
      [gate.state, gate.passes] = ["live", false];
      await until(() => gate.points.length === 1);
    });
    expect((await kept())!.id).toBe(before);
  });

  it("never removes a machine that nothing can take the place of", async () => {
    const keeper = await protect();
    const before = (await kept())!.id;
    [gate.points, gate.state] = [[], "suspect"];
    expect(await keeper.run()).toBe("given-up");
    expect(named("given-up")).toMatchObject([{ why: expect.stringContaining("there is no point to go back to") }]);
    expect((await kept())!.id).toBe(before);
  });

  it("says so when the gate went on with a new log, and takes a point at once", async () => {
    const keeper = await protect();
    await during(keeper, async () => {
      await until(() => gate.keeper !== null);
      await new Promise((r) => setTimeout(r, 300));
      [gate.points, gate.end] = [[], 3];
      await until(() => gate.points.length === 1);
    });
    expect(named("new-log")).toHaveLength(1);
  });

  it("gives a machine of which no point can be taken a rest, although clients wait for one", async () => {
    const keeper = await protect();
    const capture = vi.spyOn(client.machine, "capture").mockRejectedValue(new Error("no"));
    gate.held = 1;
    await during(keeper, () => new Promise((r) => setTimeout(r, 1_000)));
    expect(capture.mock.calls.length).toBeGreaterThan(1);
    expect(capture.mock.calls.length).toBeLessThan(6);
  });

  it("gives each point a name that looks newer than those before, also when another keeper's clock was ahead", async () => {
    const ahead = `redis-${(Date.now() + 3_600_000).toString(36)}-9`;
    const keeper = await protect();
    gate.points.push(ahead);
    await during(keeper, async () => {
      await until(() => gate.keeper !== null);
      await new Promise((r) => setTimeout(r, 300));
      gate.held = 1;
      await until(() => gate.points.at(-1) !== ahead);
    });
    const [old, young] = [ahead, gate.points.at(-1)!].map((p) => parseInt(p.split("-").at(-2)!, 36));
    expect(young).toBeGreaterThan(old!);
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

  it("takes nothing away while a keeper is at work elsewhere, and does once that one is gone", async () => {
    await protect();
    await during(await resume(), async () => {
      await until(() => gate.keeper !== null);
      const at = gate.keeper;
      await expect(unprotect(client, "redis")).rejects.toThrow(`keeper ${at} is at work: stop it first`);
      expect([await theGate(), (await client.point.list()).length]).toEqual([expect.anything(), gate.points.length]);
    });
    await unprotect(client, "redis");
    expect((await client.machine.list()).map((m) => m.name)).toEqual(["redis"]);
  }, 20_000);

  it("hears nothing of the gate and the cluster any more once it has ended by itself", async () => {
    const keeper = await protect();
    const signals: AbortSignal[] = [];
    const watch = client.events.watch.bind(client.events);
    vi.spyOn(client.events, "watch").mockImplementation((how) => (signals.push(how!.signal!), watch(how)));
    vi.spyOn(keeper as never, "look").mockRejectedValue(new Error("no more"));
    await keeper.run().catch(() => undefined);
    expect(signals.map((s) => s.aborted)).toEqual([true]);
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

  it("goes on with the gate that another keeper made in the same moment, and takes nothing of it away", async () => {
    const create = client.machine.create.bind(client.machine) as (...a: unknown[]) => unknown;
    let first: Keeper | undefined;
    const spy = vi.spyOn(client.machine, "create").mockImplementation((async (...a: [{ name: string }]) => {
      if (a[0].name !== "redis-gate") return create(...a);
      spy.mockImplementation(((...b: [{ name: string }]) => (b[0].name === "redis-gate" && first ? Promise.reject(new VirtaxError({ class: "conflict", code: "address-taken" } as never)) : create(...b))) as never);
      first = await protect();
      throw new VirtaxError({ class: "conflict", code: "address-taken" } as never);
    }) as never);
    const second = await protect();
    expect((await client.machine.list({ labels: { [GATE_FOR]: "redis" } })).map((m) => m.id)).toEqual([first!.gate.machine.id]);
    expect([second.gate.machine.id, (await kept())?.labels?.[FOR], await client.disk.list({ labels: { [GATE_FOR]: "redis" } })]).toEqual([first!.gate.machine.id, "redis", [expect.anything()]]);
  }, 20_000);

  it("leaves no gate disk behind when the gate's machine cannot be made", async () => {
    const disks = () => client.disk.list({ labels: { [GATE_FOR]: "redis" } });
    const spy = vi.spyOn(client.machine, "create").mockRejectedValue(new VirtaxError({ class: "exhausted", code: "no-room" }));
    await expect(protect()).rejects.toThrow();
    expect(await disks()).toEqual([]);
    expect((await client.machine.list()).map((m) => [m.name, m.labels])).toEqual([["redis", { team: "a" }]]);
    spy.mockRestore();
    await protect();
    expect(await disks()).toHaveLength(1);
    await unprotect(client, "redis");
    expect(await disks()).toEqual([]);
  });

  it("takes away the second machine that another keeper left behind, and tells the gate", async () => {
    await protect();
    const from = await client.image.oci("docker.io/library/redis:7.4-alpine");
    const second = await client.machine.create({ name: "redis-second", labels: { [SECOND_FOR]: "redis" }, from, devices: [client.machine.device.net({ network: net })] }, { wait: true });
    gate.second = { at: ipOf(await client.machine.get(second.arrived))!, point: gate.points[0]!, state: "following", late: 3 };
    await during(await resume(), () => until(async () => gate.second === null && (await count(SECOND_FOR)) === 0));
    expect(gate.heard.filter((words) => words.startsWith("leave"))).toEqual(["leave"]);
    expect(named("lost")).toEqual([]);
  });

  it("does not hold it against a point that a machine before it does not stop", async () => {
    await protect();
    const machine = (await kept())!;
    vi.spyOn(client.machine, "remove").mockRejectedValue(new VirtaxError({ class: "conflict", code: "wrong-phase" } as never));
    vi.useFakeTimers({ toFake: ["Date"] });
    const gone = removeMachine(client, machine.id).then(() => undefined, (error: unknown) => error);
    const clock = setInterval(() => vi.advanceTimersByTime(60_000), 10);
    try {
      expect(passes(await gone)).toBe(true);
    } finally {
      clearInterval(clock);
      vi.useRealTimers();
      vi.restoreAllMocks();
    }
  });

  it.each([
    ["leaves no disk of a machine behind that its worker lets go of a little later", "worker-1", [0, 3]],
    ["does not wait for a dead worker to let go of a disk", "worker-9", [1, 1]],
  ])("%s", async (_, worker, then) => {
    const machine = (await redis())!;
    cloud.state["members"]!.push({ node: { worker: { name: "worker-9", at: "10.0.0.19" } }, has: { architecture: "ARCHITECTURE_X86_64" }, membership: "MEMBERSHIP_SERVING", health: "HEALTH_DEAD" });
    const remove = client.disk.remove.bind(client.disk);
    let tries = 0;
    vi.spyOn(client.disk, "remove").mockImplementation((async (...args: Parameters<typeof remove>) => {
      if (++tries < 3) throw new VirtaxError({ class: "conflict", code: "disk-not-let-go", worker } as never);
      return remove(...args);
    }) as never);
    try {
      await removeMachine(client, machine.id, "all");
      expect([(await client.machine.list()).length, (await client.disk.list()).length, tries]).toEqual([0, ...then]);
    } finally {
      vi.restoreAllMocks();
    }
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
      await until(() => named("cluster-back").length === 1);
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

  it("gives up a point that does not get ready, takes another, and waits longer for that one", async () => {
    const keeper = await Keeper.protect(client, "redis", program, { ...options, every: 100 });
    const ready = client.waitForReady.bind(client);
    const stuck: string[] = [];
    vi.spyOn(client, "waitForReady").mockImplementation((async (...args: Parameters<typeof ready>) => {
      const { name = "" } = args[0] as { name?: string };
      if (stuck.length === 2) return ready(...args);
      stuck.push(name);
      return new Promise(() => undefined);
    }) as never);
    events = [];
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      await during(keeper, async () => {
        for (let n = 0; n < 200 && named("point").length === 0; n++) {
          vi.advanceTimersByTime(5_000);
          await new Promise((r) => setTimeout(r, 100));
        }
      });
    } finally {
      vi.useRealTimers();
    }
    expect(named("no-point").map((e) => e.why)).toEqual(["it was not ready after 30 s", "it was not ready after 60 s"]);
    expect(named("point").length).toBeGreaterThan(0);
    expect(named("lost")).toEqual([]);
    const left = (await client.point.list()).map((p) => p.name);
    expect(stuck.filter((name) => left.includes(name) || gate.points.includes(name))).toEqual([]);
  }, 30_000);

  describe("when the storage pool fills up", () => {
    const GIB = 2 ** 30;
    /** A pool of 64 GiB, of which 16 are kept for what is new. */
    const filled = (used: () => number) => vi.spyOn(client.cluster, "pool").mockImplementation(async () => ({ volumes: [{ volume: "one", size: 64 * GIB, used: used() * GIB, handed: 0, by: [] }], reserve: 16 * GIB }));
    /** What the keeper did in this many seconds of a clock that runs ahead. */
    const after = async (keeper: Keeper, seconds: number) => {
      vi.useFakeTimers({ toFake: ["Date"] });
      events = [];
      try {
        await during(keeper, async () => {
          for (let n = 0; n < seconds; n += 2) {
            vi.advanceTimersByTime(2_000);
            await new Promise((r) => setTimeout(r, 25));
            keeper["raise"]();
          }
        });
      } finally {
        vi.useRealTimers();
      }
    };

    it("takes points as often as it was told while there is plenty", async () => {
      filled(() => 30);
      await after(await Keeper.protect(client, "redis", program, { ...options, every: 10_000 }), 200);
      expect(named("point").length).toBeGreaterThan(12);
      expect(named("little-room")).toEqual([]);
    });

    it("takes them less often, and says so", async () => {
      filled(() => 42);
      const keeper = await Keeper.protect(client, "redis", program, { ...options, every: 10_000 });
      await until(() => named("little-room").length === 1);
      expect(named("little-room")).toMatchObject([{ left: 6 * GIB, every: 40_000 }]);
      await after(keeper, 200);
      expect(named("point").length).toBeGreaterThan(2);
      expect(named("point").length).toBeLessThan(7);
      expect(named("little-room")).toEqual([]);
    });

    it("makes the last quarter, which would be gone in 48 minutes, last for most of a day", async () => {
      let [used, hours] = [36, 0];
      filled(() => used);
      const said: number[] = [];
      const room = new Room(client, (_, times) => void said.push(times));
      // Each point takes two places of 64 MiB, and one is due every 30 seconds.
      for (; used < 48; used += 0.125) {
        room["asked"] = 0;
        room.look();
        await new Promise((r) => setImmediate(r));
        hours += (30 * room.times) / 3600;
      }
      expect(hours).toBeGreaterThan(20);
      expect(said.length).toBeLessThan(10);
    });

    it("tries less and less often when points come to nothing, and looks how much room there is", async () => {
      filled(() => 47);
      const keeper = await Keeper.protect(client, "redis", program, { ...options, every: 10_000 });
      await until(() => named("little-room").length === 1);
      const pool = vi.mocked(client.cluster.pool);
      pool.mockClear();
      vi.spyOn(client.machine, "capture").mockRejectedValue(new Error("the disk is full"));
      await after(keeper, 200);
      expect(named("no-point").length).toBeGreaterThan(2);
      expect(named("no-point").length).toBeLessThan(10);
      expect(pool.mock.calls.length).toBeGreaterThan(1);
      vi.restoreAllMocks();
    });

    it("goes on when the pool cannot be asked", async () => {
      vi.spyOn(client.cluster, "pool").mockRejectedValue(new Error("this key may not"));
      await after(await Keeper.protect(client, "redis", program, { ...options, every: 10_000 }), 100);
      expect(named("point").length).toBeGreaterThan(5);
    });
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
    // Shorter than it takes one to look again, so that the other one gets its turn.
    gate.lease = 400;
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

  describe("when the cluster does not answer", () => {
    /** Nobody can ask the cluster for anything from now on. Gives back how that ends. */
    const outage = () => {
      const { machine, point, disk, node } = client;
      const asked: [object, string[]][] = [
        [machine, ["list", "get", "exec", "capture", "create", "start", "stop", "remove", "update"]],
        [machine.fs, ["read", "readText", "write", "rename", "mkdir", "exists", "remove"]],
        [point, ["list", "get", "remove"]],
        [disk, ["list", "get", "copy", "remove"]],
        [node, ["list"]],
      ];
      const spies = asked.flatMap(([part, names]) => names.map((name) => vi.spyOn(part as never, name as never).mockImplementation((() => Promise.reject(new VirtaxError({ class: "unavailable", code: "api-unreachable" }))) as never)));
      return () => spies.forEach((spy) => spy.mockRestore());
    };
    /** It is away for a while, from when the gate was about to be told this, or from when it has done it and says so. */
    const awayAt = (when: "beforehand" | "afterwards", command: string) => {
      let gone = false;
      gate[when] = (said) => {
        if (gone || !said.startsWith(command)) return;
        gone = true;
        setTimeout(outage(), 400);
        throw new Error("the way to the gate broke");
      };
    };
    const heard = (what: string) => gate.heard.filter((h) => h.startsWith(what));
    const nothingLost = () => expect([named("refused"), named("given-up"), named("cluster-away").length, named("cluster-back").length]).toEqual([[], [], 1, 1]);

    it("goes on, says so once, and brings back what was lost meanwhile", async () => {
      await during(await protect(), async () => {
        const back = outage();
        await until(() => named("cluster-away").length === 1);
        gate.state = "suspect";
        await new Promise((r) => setTimeout(r, 1200));
        back();
        await until(() => named("recovered").length === 1);
      });
      nothingLost();
      expect(named("waiting")).toEqual([]);
      expect((await kept())?.phase).toBe("running");
    });

    it("goes on when one command gets no answer", async () => {
      const keeper = await protect();
      let silent = 0;
      answer = (exec) => (exec.command[2] === "hold" && silent++ % 3 === 0 ? Promise.resolve({ code: 128 }) : gate.exec(exec));
      await during(keeper, async () => {
        await until(() => silent > 2);
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
      });
      expect([...named("refused"), ...named("given-up")]).toEqual([]);
    }, 10_000);

    const WHEN = ["beforehand", "afterwards"] as const;

    it.each(["hold", "lost", "expect", "restored"].flatMap((command) => WHEN.map((when) => [command, when] as const)))("brings the machine back once when nobody knows whether the gate heard %s (%s)", async (command, when) => {
      await during(await protect(), async () => {
        await until(() => gate.keeper !== null);
        gate.state = "suspect";
        awayAt(when, command);
        await until(() => named("recovered").length === 1);
        await new Promise((r) => setTimeout(r, 300));
      });
      nothingLost();
      expect([named("recovered").length, heard("restored").length, gate.state, (await kept())?.phase]).toEqual([1, 1, "live", "running"]);
    });

    it("does not throw a copy away that catches up meanwhile", async () => {
      await during(await protect(), async () => {
        await until(() => gate.keeper !== null);
        gate.slow = 600;
        gate.afterwards = (command) => {
          if (!command.startsWith("restored")) return;
          gate.afterwards = () => undefined;
          setTimeout(() => setTimeout(outage(), 800), 100);
        };
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
      });
      nothingLost();
      expect([heard("lost").length, heard("restored").length]).toEqual([1, 1]);
    });

    it("makes another copy when nobody knows whether the gate has refused this one or the one before", async () => {
      const keeper = await protect();
      await keeper.takePoint();
      const [old, young] = gate.points as [string, string];
      gate.refuses = new Set([young]);
      // As the gate itself does: the last refusal is what it says until it is told of the next copy.
      gate.atLoss = (losses) => void (losses > 1 && (gate.state = "refused"));
      const restored = gate["obey"].bind(gate);
      gate["obey"] = (words) => (words[0] === "restored" && (gate.state = "lost"), restored(words));
      await during(keeper, async () => {
        gate.state = "suspect";
        await until(() => heard("restored").length === 1);
        awayAt("beforehand", "restored");
        await until(() => named("recovered").length === 1);
      });
      expect(named("refused")).toMatchObject([{ point: young }]);
      expect(heard("restored")).toEqual([`restored ${young}`, `restored ${old}`]);
    });

    it("holds it against no point when it is away while a copy is made", async () => {
      await during(await protect(), async () => {
        vi.spyOn(client.machine, "create").mockImplementationOnce((() => {
          setTimeout(outage(), 400);
          return Promise.reject(new VirtaxError({ class: "unavailable", code: "outcome-unknown" }));
        }) as never);
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
      });
      nothingLost();
    });

    it.each(WHEN)("lets the second machine take over once (%s)", async (when) => {
      await during(await Keeper.protect(client, "redis", program, { ...options, standby: true }), async () => {
        await until(() => gate.second !== null);
        awayAt(when, "take-over");
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
      });
      nothingLost();
      expect(named("recovered")).toMatchObject([{ recovery: { second: true } }]);
      expect([heard("take-over").length, heard("lost")]).toEqual([1, []]);
      expect(ipOf(await redis())).toBe(gate.machine);
    });

    it.each(["change-over", "did"].flatMap((command) => WHEN.map((when) => [command, when] as const)))("undoes a change once when nobody knows whether the gate heard %s (%s)", async (command, when) => {
      const keeper = await protect();
      await keeper.takePoint();
      const [old] = gate.points;
      await during(keeper, async () => {
        awayAt(when, command);
        await (await resume()).heal(old!);
        await until(() => gate.asked === null);
        await until(async () => ipOf(await redis()) === gate.machine);
      });
      expect([named("healed").length, heard("follow").length, heard("change-over").length]).toEqual([1, 1, 1]);
    });

    it("does not go back twice, and says that nobody knows", async () => {
      const keeper = await protect();
      awayAt("afterwards", "rewind");
      await expect(keeper.rewind("FLUSHALL")).rejects.toThrow(/nobody knows whether it goes back/);
      expect(heard("rewind")).toHaveLength(1);
    });

    it("goes back although it cannot be asked for a while how that goes", async () => {
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => gate.keeper !== null);
        const other = await resume();
        gate.afterwards = (command) => {
          if (command.startsWith("rewind")) setTimeout(() => setTimeout(outage(), 400), 5);
        };
        expect(await other.rewind("FLUSHALL")).toBe(true);
      });
      expect(heard("rewind")).toHaveLength(1);
    });

    it("ends when the gate is gone for good, and nobody else has its log", async () => {
      const keeper = await protect();
      const running = keeper.run();
      const door = (await theGate())!;
      await client.machine.stop(door, { force: true, wait: true });
      await client.machine.remove(door);
      answer = () => Promise.reject(new Error("there is no such machine"));
      await expect(running).rejects.toThrow(/the gate's machine is gone/);
    });
  });

  describe("once no point brought the machine back", () => {
    const giveUp = async () => {
      const keeper = await protect();
      gate.refuses = new Set([...gate.points, `${gate.points[0]} paced`]);
      gate.state = "suspect";
      expect(await keeper.run()).toBe("given-up");
      gate.refuses.clear();
      [events, gate.heard] = [[], []];
      // It still says why it refused the last one.
      gate.state = "refused";
    };
    const tried = () => gate.heard.filter((h) => h.startsWith("lost") || h.startsWith("restored"));
    afterEach(() => void vi.unstubAllEnvs());

    it("does not try again by itself, and says why", async () => {
      await giveUp();
      expect(await (await resume()).run()).toBe("given-up");
      expect(named("given-up")).toMatchObject([{ why: "output byte 7 differs" }]);
      await expect((await resume()).point()).rejects.toThrow(/cannot be brought back/);
      expect(tried()).toEqual([]);
    });

    it("tries again when it is told to", async () => {
      await giveUp();
      const keeper = await resume();
      await keeper.tryAgain();
      await during(keeper, () => until(() => named("recovered").length === 1));
      // That was the end of it.
      gate.state = "lost";
      await during(await resume(), () => until(() => named("recovered").length === 2));
    });

    it("goes back further when it is told to", async () => {
      await giveUp();
      expect(await (await resume()).rewind("FLUSHALL")).toBe(true);
      expect(named("recovered")).toHaveLength(1);
    });

    it("stays there in the cluster, where it would only be started again, until somebody says what to do", async () => {
      await giveUp();
      vi.stubEnv("TWINCUT_KEEPER", "abcd1234");
      const inside = await resume();
      await during(inside, async () => {
        await until(() => named("given-up").length === 1);
        await new Promise((r) => setTimeout(r, 1500));
        expect([named("given-up").length, tried(), gate.keeper]).toEqual([1, [], "abcd1234"]);
        vi.unstubAllEnvs();
        expect(await (await resume()).rewind("FLUSHALL")).toBe(true);
        await until(() => named("point").length === 1);
        gate.refuses = new Set([...gate.points, `${gate.points.at(-1)} paced`]);
        gate.state = "suspect";
        vi.stubEnv("TWINCUT_KEEPER", "abcd1234");
        await until(() => named("given-up").length === 2);
      });
    }, 15_000);
  });

  describe("when somebody pauses the machine", () => {
    it.each(["paused", "hibernated"] as const)("leaves it alone while it is %s, says so once, and takes no points", async (phase) => {
      const keeper = await Keeper.protect(client, "redis", program, { ...options, every: 100 });
      await (phase === "paused" ? client.machine.pause((await kept())!, { wait: true }) : client.machine.hibernate((await kept())!, { wait: true }));
      gate.state = "suspect";
      events = [];
      await during(keeper, async () => {
        await until(() => named("resting").length === 1);
        await new Promise((r) => setTimeout(r, 1500));
      });
      expect(events).toMatchObject([{ what: "resting", phase }]);
    });

    it("gives the gate a moment to hear it when it goes on", async () => {
      const keeper = await protect();
      await client.machine.pause((await kept())!, { wait: true });
      gate.state = "suspect";
      await during(keeper, async () => {
        await until(() => named("resting").length === 1);
        await client.machine.resume((await kept())!, { wait: true });
        await new Promise((r) => setTimeout(r, 1200));
        gate.state = "live";
        await new Promise((r) => setTimeout(r, 300));
        expect(named("lost")).toEqual([]);
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
      });
    });
  });

  it("says that another keeper is at work, and that it takes over only after that one", async () => {
    await protect();
    await during(await resume(), async () => {
      await until(() => gate.keeper !== null);
      const first = gate.keeper;
      await during(await resume(), () => until(() => named("standing-by").length === 1));
      expect(named("standing-by")).toMatchObject([{ keeper: first }]);
    });
  });

  describe("looking at the past", () => {
    const scenes = () => client.machine.list({ labels: { [SCENE_FOR]: "redis" } });
    const looking = async <T>(work: (past: Past) => Promise<T>): Promise<T> => {
      await client.machine.fs.write((await theGate())!, "/twincut/log", "all of it");
      const past = await Past.of(client, "redis");
      return work(past).finally(() => past.close());
    };
    const nothingLeft = async () => {
      expect([await scenes(), (await client.network.list()).length, await client.disk.list({ labels: { [SCENE_FOR]: "redis" } })]).toEqual([[], 1, []]);
      expect(gate.pinned.size).toBe(0);
    };

    it.each<[string, Moment, number, string | undefined]>([
      ["right before the last request with a text", { before: "set b" }, 3, "set b 2"],
      ["right before what came in at a place", { at: 2 }, 1, "set b 1"],
      ["as it was some time ago", { ago: 1_500 }, 2, "set c"],
      ["as it is now", "now", 4, undefined],
    ])("shows the machine in one of its own %s", async (_, moment, told, next) => {
      await protect();
      gate.inputs = ["set a", "set b 1", "set c", "set b 2"];
      // It is just after the last one.
      vi.spyOn(Date, "now").mockReturnValue(4_100 - AHEAD);
      const live = (await kept())!;
      await looking(async (past) => {
        const scene = await past.open(moment);
        expect(gate.told.get(scene.machine.id)).toBe(told);
        expect(scene.next?.text).toBe(next);
        if (scene.next) expect(scene.next.when.getTime()).toBe((told + 1) * 1000 - AHEAD);
        // It is alone on a network of its own, and the one that is kept is as it was.
        const net = scene.machine.devices.find((d) => d.kind === "net")!;
        expect([net.network === live.devices.find((d) => d.kind === "net")!.network, net.egress]).toEqual([false, false]);
        expect((await client.network.members(net.network)).map((m) => m.machine)).toEqual([scene.machine.id]);
        expect((await kept())?.id).toBe(live.id);
        await scene.close();
      });
      expect(gate.heard.filter((h) => /^(lost|restored|expect)/.test(h))).toEqual([]);
      vi.mocked(Date.now).mockRestore();
      await nothingLeft();
    });

    it("plays the log with the words that the gate was started with, and at the original pace if it has to", async () => {
      await Keeper.protect(client, "redis", { ...program, excuse: ["Date: *29"], cover: [{ port: 6379 }], sync: true }, options);
      gate.inputs = ["set a"];
      gate.hurried = true;
      await looking((past) => past.open("now").then((scene) => scene.close()));
      const [fast, slow] = gate.runs;
      const door = ipOf(await theGate());
      expect(fast).toBe(`--machine ${ipOf(await kept())} --listen ${door}:6379 --turns strict --patience 1000 --cover 6379 --excuse Date: *29 --log /twincut/scene --inside ${gate.points[0]}`);
      expect(slow).toBe(`${fast} --paced`);
      await nothingLeft();
    });

    it("finds the one request that broke something, and keeps the points for as long as it looks", async () => {
      const keeper = await protect();
      const [oldest] = gate.points;
      gate.inputs = Array.from({ length: 100 }, (_, i) => (i === 61 ? "spoil" : `set key ${i}`));
      const looks: Looked[] = [];
      let newer: Promise<void> | undefined;
      const found = await looking(async (past) => {
        const found = await past.bisect(
          async ({ machine }) => {
            newer ??= (async () => {
              for (let i = 0; i < 3; i++) await keeper.takePoint();
            })();
            await newer;
            return gate.told.get(machine.id)! <= 61;
          },
          { tell: (look) => looks.push(look) },
        );
        expect(gate.points).toContain(oldest);
        return found;
      });
      expect(found).toMatchObject({ culprit: { place: 62, text: "spoil", connection: 7 }, inputs: 100, looks: looks.length });
      // Three at once leave a quarter each time.
      expect(looks.length).toBeLessThan(2 + 3 * 5);
      await nothingLeft();
      await keeper.takePoint();
      expect(gate.points).not.toContain(oldest);
    }, 30_000);

    it.each([
      ["it was so from the start", 0, /already at the oldest point/],
      ["all is well", 1_000, /all is well now/],
    ])("says so when %s", async (_, from, says) => {
      await protect();
      gate.inputs = ["set a", "set b"];
      await expect(looking((past) => past.bisect(async ({ machine }) => gate.told.get(machine.id)! < from))).rejects.toThrow(says);
      await nothingLeft();
    });

    it("leaves nothing behind when the moment is not there, the check cannot be made, or all is taken away", async () => {
      await protect();
      gate.inputs = ["set a"];
      await expect(looking((past) => past.open({ before: "get" }))).rejects.toThrow(/no request in the log holds that/);
      await nothingLeft();
      await expect(looking((past) => past.bisect(() => Promise.reject(new Error("no such program"))))).rejects.toThrow(/no such program/);
      await nothingLeft();
      await looking((past) => past.open("now"));
      await looking((past) => past.open("now"));
      // Somebody who was ended in the middle left a copy of the log on the gate's disk. Another one may just be at work.
      expect(gate.tidied.filter((words) => words.startsWith("find") && words.includes("-mmin +"))).toHaveLength(4);
      gate.tidied.length = 0;
      expect(await closeScenes(client, "redis")).toBe(2);
      expect(gate.tidied).toEqual([expect.stringMatching(/^find \/twincut -maxdepth 1 \( -name past-\* -o -name slice-\* \) -exec rm -f/)]);
      await nothingLeft();
      await looking((past) => past.open("now"));
      await unprotect(client, "redis");
      await nothingLeft();
    });

    it("waits for those that still look when one fails, and takes all of them away", async () => {
      await protect();
      gate.inputs = ["set a", "set b"];
      let looks = 0;
      const check = async () => {
        if (looks++ > 0) throw new Error("no such program");
        await new Promise((r) => setTimeout(r, 400));
        return true;
      };
      await expect(looking((past) => past.bisect(check))).rejects.toThrow(/no such program/);
      await nothingLeft();
    });

    it("takes away what was made although no answer came", async () => {
      await protect();
      gate.inputs = ["set a"];
      const create = client.machine.create.bind(client.machine);
      vi.spyOn(client.machine, "create").mockImplementationOnce(async (...all) => {
        await create(...(all as Parameters<typeof create>));
        throw new Error("the call broke");
      });
      await expect(looking((past) => past.open("now"))).rejects.toThrow(/the call broke/);
      await nothingLeft();
    });

    it("makes no more machines once it is called off, and takes away those that are there", async () => {
      await protect();
      gate.inputs = Array.from({ length: 100 }, (_, i) => `set key ${i}`);
      const enough = new AbortController();
      await client.machine.fs.write((await theGate())!, "/twincut/log", "all of it");
      const past = await Past.of(client, "redis", enough.signal);
      let looks = 0;
      const found = past.bisect(async ({ machine }) => {
        if (++looks === 4) enough.abort(new Error("it was called off"));
        return gate.told.get(machine.id)! <= 61;
      });
      await expect(found.finally(() => past.close())).rejects.toThrow(/called off/);
      expect(looks).toBeLessThan(8);
      await nothingLeft();
    });

    it("keeps older points when it is asked for a longer past", async () => {
      let now = Date.now();
      vi.spyOn(Date, "now").mockImplementation(() => now);
      const keeper = await Keeper.protect(client, "redis", program, { ...options, keep: 2, history: 60_000 });
      for (let i = 0; i < 60; i++) {
        now += 5_000;
        await keeper.takePoint();
      }
      const ages = gate.points.map((p) => (now - parseInt(p.split("-").at(-2)!, 36)) / 1000);
      vi.mocked(Date.now).mockRestore();
      expect(ages[0]).toBeGreaterThanOrEqual(60);
      expect(ages[0]).toBeLessThanOrEqual(70);
      expect(ages.length).toBeLessThan(14);
    });
  });

  describe("when somebody changed the machine from inside", () => {
    const many = { ...options, keep: 20 };
    const points = async (n: number, more: KeeperOptions = {}) => {
      const keeper = await Keeper.protect(client, "redis", program, { ...many, ...more });
      while (gate.points.length < n) await keeper.takePoint();
      await client.machine.fs.write((await theGate())!, "/twincut/log", "all of it");
      return { keeper, all: [...gate.points] };
    };
    const audit = async (print: (point: string) => string): Promise<{ audit: Audit; lived: Lived[] }> => {
      const past = await Past.of(client, "redis");
      const lived: Lived[] = [];
      try {
        return { audit: await past.audit(async (scene) => print(scene.point), { tell: (one) => lived.push(one) }), lived };
      } finally {
        await past.close();
      }
    };
    const nothingLeft = async () => expect([await count(SCENE_FOR), await count(SECOND_FOR), (await client.network.list()).length, gate.pinned.size, gate.asked]).toEqual([0, 0, 1, 0, null]);

    it("finds between which two points that was, however many there are", async () => {
      const { all } = await points(12);
      for (const from of [1, 6, 11]) {
        const { audit: found, lived } = await audit((point) => (all.indexOf(point) < from ? "100" : "1000000"));
        expect(found).toMatchObject({ points: 12, looks: lived.length, changed: { clean: { point: all[from - 1], print: "100" }, since: { point: all[from], print: "1000000" }, from: all[Math.max(0, from - 2)] } });
        expect(lived.length).toBeLessThanOrEqual(2 + 3 + 3);
      }
      await nothingLeft();
    });

    it("finds it as well when older copies are refused, since a client was told", async () => {
      const { all } = await points(6);
      gate.refuses = new Set(all.slice(0, 4).flatMap((point) => [point, `${point} paced`]));
      const { audit: found } = await audit(() => "");
      expect(found.changed).toMatchObject({ clean: { point: all[3], refused: "output byte 7 differs" }, since: { point: all[4], print: "" }, from: all[2] });
      await nothingLeft();
    });

    it("says so when all copies are alike, when there is one point only, and when no copy is like the machine", async () => {
      const { keeper, all } = await points(1);
      await expect(audit(() => "")).rejects.toThrow(/it takes two points/);
      const newest = (await keeper.takePoint())!;
      expect((await audit(() => "same")).audit).toEqual({ points: 2, looks: 2 });
      gate.refuses = new Set([...all, newest]);
      await expect(audit(() => "")).rejects.toThrow(/not even a copy of the newest point/);
      await nothingLeft();
    });

    const healed = async (point: string, first: Machine) => {
      const machine = (await client.machine.list({ labels: { [FOR]: "redis" } })).find((m) => ipOf(m) === gate.machine)!;
      expect(named("healed")).toMatchObject([{ point, pause: 12 }]);
      expect([named("lost"), named("refused")]).toEqual([[], []]);
      expect([gate.machine, machine.id === first.id, machine.labels]).toEqual([ipOf(machine), false, { team: "a", [FOR]: "redis", [FACE]: ipOf(first) }]);
      // Nothing is left of the one that was changed, and this one may speak to all.
      await until(async () => !(await client.machine.list()).some((m) => m.id === first.id));
      await until(() => gate.masks.includes(`${ipOf(first)} as ${ipOf(machine)} open`));
      await nothingLeft();
    };

    it("has the keeper at work put the machine as it was before that in its place", async () => {
      const { keeper, all } = await points(5);
      const first = (await kept())!;
      await during(keeper, async () => {
        await (await resume()).heal(all[2]!);
        await until(() => gate.points.length > 3);
        await healed(all[2]!, first);
        // The newer points hold what was undone, and are gone. The first new one is of the machine that is there now.
        expect(gate.points.slice(0, 3)).toEqual(all.slice(0, 3));
        expect(all).not.toContain(gate.points[3]);
      });
    });

    it("does it itself when no keeper is at work", async () => {
      const { all } = await points(3);
      const first = (await kept())!;
      await (await resume()).heal(all[1]!);
      await healed(all[1]!, first);
      expect(gate.keeper).toBeNull();
    });

    it("leaves the machine alone when a client was told of the change, or there is no such point", async () => {
      const { keeper, all } = await points(3);
      const first = (await kept())!;
      gate.odd = 'connection 3: the machine said "1000000" before and now says "100"';
      await during(keeper, async () => {
        const other = await resume();
        await expect(other.heal(all[0]!)).rejects.toThrow(gate.odd!);
        await expect(other.heal("redis-0-0")).rejects.toThrow("there is no point redis-0-0");
        await nothingLeft();
        gate.odd = null;
        await other.point();
      });
      expect([(await kept())?.id, gate.machine, gate.points.slice(0, 3), named("healed"), named("lost")]).toEqual([first.id, ipOf(first), all, [], []]);
      expect(gate.points.length).toBeGreaterThan(3);
    });

    it("is done all the same when the machine is lost while the other one catches up", async () => {
      const { keeper, all } = await points(4);
      await during(keeper, async () => {
        const healing = (await resume()).heal(all[1]!);
        await until(() => gate.second !== null);
        gate.second = { ...gate.second!, late: 9_000 };
        await new Promise((r) => setTimeout(r, 200));
        expect(gate.machine).toBe(ipOf(await kept()));
        gate.state = "suspect";
        await healing;
        await until(() => gate.points.length > 2);
        expect(named("recovered")).toMatchObject([{ recovery: { second: true, point: all[1] } }]);
        expect(named("healed")).toHaveLength(1);
        expect(gate.points.filter((p) => all.includes(p))).toEqual(all.slice(0, 2));
      });
    });

    it("makes the next second machine from what it is then", async () => {
      const { keeper, all } = await points(3, { standby: true });
      await during(keeper, async () => {
        await until(() => gate.second?.point === all[2]);
        await (await resume()).heal(all[0]!);
        await until(() => gate.second !== null);
        expect(gate.points).toContain(gate.second!.point);
        expect(all.slice(1)).not.toContain(gate.second!.point);
      });
      expect(named("healed")).toHaveLength(1);
    });
  });

  describe("stepping in front of a machine in use", () => {
    const inPlace = { ...program, inPlace: true };
    const met = ["40001 10.0.0.2:6379 10.0.0.9:40001 7 7 1448 7", "40002 10.0.0.2:6379 10.0.0.9:40002 7 7 1448 7"];
    const passing = ["40003 10.0.0.2:6379 10.0.0.9:40003 0 0 0 0"];
    /** What the program was told in machines other than the gate's, in order: each with the address of its machine. */
    let told: string[];
    let goesWrong: (exec: FakeExec) => FakeRan | undefined;
    const ips = async () => Object.fromEntries((await client.machine.list()).map((m) => [m.name, ipOf(m)]));
    const text = (machine: Machine | undefined, path: string) => Buffer.from(cloud.files(machine!.id).get(path)?.bytes ?? []).toString();
    const names = (m: Machine | undefined) => (m?.devices.find((d) => d.kind === "net") as { names: readonly string[] }).names;
    const disks = async () => (await client.disk.list()).filter((d) => Object.keys(d.labels ?? {}).some((l) => l.startsWith("twincut"))).map((d) => d.name);

    beforeEach(async () => {
      told = [];
      goesWrong = () => undefined;
      const before = (await redis())!;
      await client.machine.setNames(before, before.devices.find((d) => d.kind === "net")!.name, ["cache"]);
      // The cluster here does not keep files in points.
      const files = new Map<string, [string, FakeEntry][]>();
      const [capture, create] = [client.machine.capture.bind(client.machine), client.machine.create.bind(client.machine)];
      vi.spyOn(client.machine, "capture").mockImplementation((async (...args: Parameters<typeof capture>) => {
        const there = [...cloud.files((args[0] as { id: string }).id)];
        const point = await capture(...args);
        files.set(point.id, there);
        return point;
      }) as never);
      vi.spyOn(client.machine, "create").mockImplementation((async (...args: Parameters<typeof create>) => {
        const made = await create(...args);
        const from = (args[0].from as { point?: string }).point;
        if (from && "arrived" in made) for (const [path, entry] of files.get(from) ?? []) cloud.files(made.arrived.id).set(path, entry);
        return made;
      }) as never);
      let began = "";
      answer = async (exec, files) => {
        const wrong = goesWrong(exec);
        if (wrong) return wrong;
        if (exec.command[0] === "sync") return {};
        const [, what, ...words] = exec.command;
        const at = ipOf((await client.machine.list()).find((m) => m.id === exec.machine));
        if (what === "halt" || what === "go-on" || what === "mask" || what === "shut") told.push([at, what, ...words].join(" "));
        if (what === "halt") return { output: JSON.stringify({ met, passing, called: ["10.0.0.7:5432"] }) };
        if (what === "go-on" || what === "mask" || what === "shut") return {};
        if (!files.has("/twincut/run")) return { errors: "no gate runs here", code: 1 };
        if (began !== exec.machine && files.get("/twincut/run")?.bytes?.toString().includes("--met")) {
          // It knows everybody, and that the machine is a copy that it has to join first.
          [gate.state, gate.points] = ["lost", [Buffer.from(files.get("/twincut/met")!.bytes!).toString().split("\n")[0]!]];
          await gate.exec({ ...exec, command: ["", "ctl", "expect", words.length ? (await ips())["redis"]! : ""] });
        }
        began = exec.machine;
        return gate.exec(exec);
      };
    });
    afterEach(() => void vi.restoreAllMocks());

    const stepIn = (more: object = {}) => Keeper.protect(client, "redis", { ...inPlace, ...more }, options);

    it("gives the gate the machine's address and names, and the machine another address, with all its connections", async () => {
      const before = await redis();
      await stepIn();
      const [machine, door] = [await kept(), await theGate()];
      const [was, now] = [ipOf(before), ipOf(machine)];
      expect([ipOf(door), names(door), now === was, names(machine), machine?.id === before?.id]).toEqual([was, ["cache"], false, [], false]);
      expect(machine?.labels).toEqual({ team: "a", [FOR]: "redis", [FACE]: was });
      expect(told).toEqual([`${now} shut --listen ${was}:6379 --machine ${now}`, `${was} halt --ports 6379 --for 60`, `${was} halt --for 540`, `${now} mask --as ${was} --own ${now} --gate ${was} --met /twincut/met --open`]);
      const [first] = gate.points;
      expect(text(door, "/twincut/met")).toBe([first, ...met, ...passing, ""].join("\n"));
      expect(text(machine, "/twincut/met")).toBe([...met, ...passing, ""].join("\n"));
      expect(text(door, "/twincut/run")).toMatch(/^\[ -e \/twincut\/log \] && again=--resume\n\[ "\$again" \] \|\| again="--met \/twincut\/met"\nexec \/twincut\/gate run --machine \S+ --listen \S+/);
      expect(named("stepped-in")).toMatchObject([{ address: was, point: first, met: 2, passing: 1, called: ["10.0.0.7:5432"] }]);
      expect(gate.points).toHaveLength(2);
      expect(await client.point.list({ labels: { [SEED_FOR]: "redis" } })).toEqual([]);
    });

    it("comes back from the point that it stepped in with, if the machine is lost before there is another one", async () => {
      vi.spyOn(Keeper.prototype, "takePoint").mockResolvedValue(undefined);
      const keeper = await stepIn();
      const at = ipOf(await kept());
      told = [];
      vi.mocked(Keeper.prototype.takePoint).mockRestore();
      await during(keeper, async () => {
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
      });
      expect(named("recovered")).toMatchObject([{ recovery: { point: named("stepped-in")[0]!.what === "stepped-in" && (named("stepped-in")[0] as { point: string }).point } }]);
      // Before the gate hears of it. Nothing else would let it speak.
      expect(told[0]).toMatch(new RegExp(`^${at} mask .* --open$`));
    });

    it("leaves the machine as it was when it cannot even begin", async () => {
      const before = await redis();
      vi.spyOn(client.image, "point").mockRejectedValue(new Error("no such luck"));
      await expect(stepIn()).rejects.toThrow("no gate could step in front of redis, and it goes on as before: no such luck");
      expect((await client.machine.list()).map((m) => [m.id, m.labels])).toEqual([[before!.id, { team: "a" }]]);
      expect([told.filter((t) => !t.includes("shut")), await client.point.list(), await disks()]).toEqual([[], [], []]);
    });

    it("lets the machine go on when no point can be taken of it", async () => {
      const before = await redis();
      const capture = vi.mocked(client.machine.capture).getMockImplementation()!;
      vi.mocked(client.machine.capture).mockImplementation(((machine: { id: string }, as: { name: string }) => (as.name === "redis-seed" ? capture(machine as never, as) : Promise.reject(new Error("the disk is full")))) as never);
      await expect(stepIn()).rejects.toThrow("it goes on as before: the disk is full");
      expect((await client.machine.list()).map((m) => m.id)).toEqual([before!.id]);
      expect(told.at(-1)).toBe(`${ipOf(before)} go-on`);
      expect([await client.point.list(), await disks()]).toEqual([[], []]);
    });

    it.each([
      ["the gate", "redis-gate"],
      ["the copy", "redis"],
    ])("gives the machine its address back when %s cannot be made any more", async (_, name) => {
      const before = await redis();
      const create = vi.mocked(client.machine.create).getMockImplementation()!;
      let failed = false;
      // The machine that the gate is prepared in is made with a command.
      vi.mocked(client.machine.create).mockImplementation(((as: CreateMachine, waiting?: Waiting) => (as.name === name && !("command" in as) && !failed && (failed = true) ? Promise.reject(new Error("no such luck")) : create(as, waiting as never))) as never);
      await expect(stepIn()).rejects.toThrow("it goes on as before: no such luck");
      const [machine, ...more] = await client.machine.list();
      expect([more, machine?.name, machine?.labels, ipOf(machine), names(machine)]).toEqual([[], "redis", { team: "a" }, ipOf(before), ["cache"]]);
      expect(told.at(-1)).toBe(`${ipOf(before)} go-on`);
      expect(await client.point.list()).toEqual([]);
    });

    it("gives the address and the names back when the gate is taken away", async () => {
      const was = ipOf(await redis());
      await stepIn();
      await unprotect(client, "redis");
      const [machine, ...more] = await client.machine.list();
      expect([more, machine?.labels, ipOf(machine), names(machine)]).toEqual([[], { team: "a" }, was, ["cache"]]);
      expect(told.at(-1)).toBe(`${was} mask --off`);
      expect(await client.point.list()).toEqual([]);
    });

    it("puts the next gate at the same address when the last one is gone for good", async () => {
      const was = ipOf(await redis());
      await stepIn();
      await client.machine.stop((await theGate())!, { force: true, wait: true });
      await client.machine.remove((await theGate())!);
      const at = ipOf(await kept());
      gate = Object.assign(emptyGate(), { state: "live", machine: at });
      await stepIn();
      const door = await theGate();
      expect([ipOf(door), names(door), ipOf(await kept())]).toEqual([was, ["cache"], at]);
      expect([told.filter((t) => t.includes(" halt ")).length, text(door, "/twincut/run").includes("--met")]).toEqual([2, false]);
    });

    it("does not step in where it could not keep its word", async () => {
      await expect(stepIn({ services: [{ port: 9001, to: "10.0.0.9:80" }] })).rejects.toThrow("cannot stand between them");
      await expect(stepIn({ address: "10.0.0.99" })).rejects.toThrow("no other one");
      await client.machine.update((await redis())!, { labels: { [FACE]: "10.0.0.50" } });
      await expect(stepIn()).rejects.toThrow("under another address than its own");
      expect([told, await theGate()]).toEqual([[], undefined]);
    });

    describe("with clients that write all the while", () => {
      /** How many writes each machine and each point has. */
      let writes: Map<string, number>;
      /** Those that let nothing in or out. A copy is so as well, if the machine was when its point was taken. */
      let halted: Set<string>;
      /** How many times a client was told that it is written down. */
      let written: number;
      let on: boolean;
      let writing: Promise<void>;
      let home: string;
      const where = async () => {
        const all = await client.machine.list();
        return all.map((m) => `${m.name} ${ipOf(m) === home ? "at home" : "elsewhere"}${halted.has(m.id) ? ", halted" : ""}`).sort();
      };

      beforeEach(async () => {
        const first = (await redis())!;
        [writes, halted, written, on, home] = [new Map([[first.id, 0]]), new Set(), 0, true, ipOf(first)!];
        const [capture, create] = [vi.mocked(client.machine.capture).getMockImplementation()!, vi.mocked(client.machine.create).getMockImplementation()!];
        const copied = (from: string, to: string) => {
          writes.set(to, writes.get(from) ?? 0);
          if (halted.has(from)) halted.add(to);
        };
        vi.mocked(client.machine.capture).mockImplementation((async (...args: Parameters<typeof capture>) => {
          const point = await capture(...args);
          copied((args[0] as { id: string }).id, point.id);
          return point;
        }) as never);
        vi.mocked(client.machine.create).mockImplementation((async (...args: Parameters<typeof create>) => {
          const made = (await create(...args)) as Awaited<ReturnType<typeof create>>;
          const from = (args[0].from as { point?: string }).point;
          if (from && "arrived" in made) copied(from, made.arrived.id);
          return made;
        }) as never);
        const usual = answer;
        answer = async (exec, files) => {
          const said = await usual(exec, files);
          if (!said.code && exec.command[1] === "halt") halted.add(exec.machine);
          if (!said.code && (exec.command[1] === "go-on" || exec.command[1] === "mask")) halted.delete(exec.machine);
          return said;
        };
        writing = (async () => {
          for (; on; await new Promise((r) => setTimeout(r, 1))) {
            const all = await client.machine.list();
            const door = all.find((m) => ipOf(m) === home);
            // The gate passes it on to the machine that it knows.
            const machine = door && GATE_FOR in (door.labels ?? {}) ? all.find((m) => m.name === "redis" && ipOf(m) === gate.machine) : door;
            const has = machine && writes.get(machine.id);
            if (has === undefined || machine?.phase !== "running" || halted.has(machine.id)) continue;
            writes.set(machine.id, has + 1);
            written++;
          }
        })();
      });
      const enough = async () => {
        on = false;
        await writing;
      };
      afterEach(enough);
      const later = async () => {
        const before = written;
        await until(() => written > before + 3);
      };

      it("has every write when the gate has stepped in, and when it is taken away again", async () => {
        await later();
        await stepIn();
        await later();
        await unprotect(client, "redis");
        await later();
        await enough();
        const [machine] = await client.machine.list();
        expect([await where(), writes.get(machine!.id)]).toEqual([["redis at home"], written]);
      });

      it("keeps the gate, and the machine goes on, when that cannot be taken away", async () => {
        await stepIn();
        const before = [await kept(), await theGate()].map((m) => m!.id);
        vi.spyOn(client.image, "point").mockRejectedValueOnce(new Error("no such luck"));
        await expect(unprotect(client, "redis")).rejects.toThrow("redis keeps its gate, and goes on as it was: no such luck");
        await later();
        expect([[await kept(), await theGate()].map((m) => m!.id), await where(), gate.state]).toEqual([before, ["redis elsewhere", "redis-gate at home"], "live"]);
        await unprotect(client, "redis");
        await enough();
        expect([await where(), writes.get((await redis())!.id)]).toEqual([["redis at home"], written]);
      });

      it("does not take the gate away while that one does not say that all is well, or another keeper is at work", async () => {
        await stepIn();
        gate.state = "replaying";
        await expect(unprotect(client, "redis")).rejects.toThrow("so the gate stays: it is replaying");
        gate.state = "live";
        gate.keeper = "another";
        await expect(unprotect(client, "redis")).rejects.toThrow("keeper another is at work");
        const at = ipOf(await kept());
        expect([await where(), told.filter((t) => t.startsWith(`${at} halt`))]).toEqual([["redis elsewhere", "redis-gate at home"], []]);
      }, 10_000);

      it("gives the address to the machine that the gate names, and not to one whose place it took", async () => {
        await stepIn();
        const machine = (await kept())!;
        const disk = machine.devices.find((d) => d.kind === "block")!;
        const old = await client.machine.create({ name: "redis", labels: machine.labels!, from: await client.image.oci(await client.disk.copy((disk as { disk: DiskId }).disk, {}, { wait: true })), devices: [client.machine.device.net({ network: net })] }, { wait: true });
        const gone = "arrived" in old ? old.arrived.id : "";
        const list = client.machine.list.bind(client.machine);
        vi.spyOn(client.machine, "list").mockImplementation((async (...args: Parameters<typeof list>) => (await list(...args)).sort((a, b) => Number(b.id === gone) - Number(a.id === gone))) as never);
        await unprotect(client, "redis");
        await enough();
        expect([await where(), writes.get((await redis())!.id)]).toEqual([["redis at home"], written]);
      });

      it("lets a copy speak only once nothing is left of the machine", async () => {
        const first = (await redis())!.id;
        const [usual, remove] = [answer, client.machine.remove.bind(client.machine)];
        vi.spyOn(client.machine, "remove").mockImplementation((async (...args: Parameters<typeof remove>) => {
          if (args[0] === first) await new Promise((r) => setTimeout(r, 200));
          return remove(...args);
        }) as never);
        const there: boolean[] = [];
        answer = async (exec, files) => {
          if (exec.command[1] === "mask") there.push((await client.machine.list()).some((m) => m.id === first));
          return usual(exec, files);
        };
        await stepIn();
        expect(there).toEqual([false]);
      });

      it("halts a copy for longer when the machine is slow to go", async () => {
        const first = (await redis())!.id;
        const remove = client.machine.remove.bind(client.machine);
        vi.spyOn(client.machine, "remove").mockImplementation((async (...args: Parameters<typeof remove>) => {
          if (args[0] === first) await new Promise((r) => setTimeout(r, 3_500));
          return remove(...args);
        }) as never);
        await stepIn();
        const at = ipOf(await kept());
        expect(told.filter((t) => t.startsWith(`${at} halt`) || t.startsWith(`${at} mask`))).toEqual([`${at} halt --for 540`, expect.stringMatching(/ mask .* --open$/)]);
      }, 10_000);

      it("gives it up when the point of the machine takes too long", async () => {
        const [first, timeout, wait] = [(await redis())!.id, AbortSignal.timeout.bind(AbortSignal), client.waitForReady.bind(client)];
        vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => timeout(ms > 20_000 && ms <= 30_000 ? 50 : ms));
        vi.spyOn(client, "waitForReady").mockImplementation(((thing: { name?: string }, ...more: unknown[]) => (/-0$/.test(thing.name ?? "") ? new Promise(() => undefined) : wait(thing as never, ...(more as [])))) as never);
        await expect(stepIn()).rejects.toThrow("it goes on as before: it took too long to take a point of it");
        await later();
        await enough();
        expect([(await redis())!.id, await where(), writes.get(first), await client.point.list()]).toEqual([first, ["redis at home"], written, []]);
      });

      describe("when the keeper dies over the first point, and the machine goes on by itself", () => {
        let first: string;
        beforeEach(async () => {
          first = (await redis())!.id;
          const wait = client.waitForReady.bind(client);
          const dead = new Promise<void>((died) => {
            vi.spyOn(client, "waitForReady").mockImplementation((async (thing: { name?: string }, ...more: unknown[]) => {
              const done = await wait(thing as never, ...(more as []));
              if (!/-0$/.test(thing.name ?? "")) return done;
              died();
              return new Promise(() => undefined);
            }) as never);
          });
          void Keeper.protect(client, "redis", inPlace, options).catch(() => undefined);
          await dead;
          vi.mocked(client.waitForReady).mockRestore();
          halted.delete(first);
          await later();
        });
        const has = async () => {
          await later();
          await enough();
          const machine = (await client.machine.list()).find((m) => m.name === "redis")!;
          return [machine.id === first, writes.get(machine.id) === written];
        };

        it("is kept with all it has", async () => {
          await protect();
          gate.machine = home;
          expect([await where(), (await client.point.list({ labels: { [WAS]: first } })).length]).toEqual([["redis at home", "redis-gate elsewhere"], 0]);
          expect(await has()).toEqual([true, true]);
        });

        it("has a gate step in front of it after all", async () => {
          await stepIn();
          expect(await where()).toEqual(["redis elsewhere", "redis-gate at home"]);
          expect(await has()).toEqual([false, true]);
        });

        it("is let go of with all it has", async () => {
          await unprotect(client, "redis");
          expect([await where(), await client.point.list(), await disks()]).toEqual([["redis at home"], [], []]);
          expect(await has()).toEqual([true, true]);
        });

        it("does not go back to that point, and is not there twice, when it is to start over", async () => {
          (await startOver(client, "redis", program, options)).stop();
          expect(await where()).toEqual(["redis at home", "redis-gate elsewhere"]);
          expect(await has()).toEqual([true, true]);
        });

        it("is only removed if it had stopped already", async () => {
          await client.machine.stop((await redis())!, { force: true, wait: true });
          await expect(protect()).rejects.toThrow("redis does not run, and its points are all that is left of it: start over");
          expect(await where()).toEqual([]);
          const before = written;
          (await startOver(client, "redis", program, options)).stop();
          expect([await where(), writes.get((await redis())!.id)! <= before]).toEqual([["redis elsewhere", "redis-gate at home"], true]);
        });
      });

      it("lets a copy speak that it starts over from the point that the gate stepped in with", async () => {
        vi.spyOn(Keeper.prototype, "takePoint").mockResolvedValue(undefined);
        await stepIn();
        vi.mocked(Keeper.prototype.takePoint).mockRestore();
        for (const m of await client.machine.list()) await client.machine.stop(m, { force: true, wait: true }).then(() => client.machine.remove(m));
        (await startOver(client, "redis", program, options)).stop();
        expect([await where(), told.at(-1)]).toEqual([["redis elsewhere", "redis-gate at home"], expect.stringMatching(/ mask --as .* --open$/)]);
      });
    });

    it.each(["mask --off", "go-on"])("says %s again when a machine that has just come back takes no command yet", async (what) => {
      const was = ipOf(await redis());
      let tries = 0;
      goesWrong = ({ command }) => {
        const said = command.slice(1).join(" ");
        if (said === what && ++tries < 3) return { errors: "the machine takes no commands yet", code: 1 };
        return what === "go-on" && command[1] === "mask" ? { errors: "twincut-gate: the packet rules: no", code: 1 } : undefined;
      };
      if (what === "go-on") await expect(stepIn()).rejects.toThrow("it goes on as before: the copy cannot keep its address");
      else await stepIn().then(() => unprotect(client, "redis"));
      expect([tries, (await client.machine.list()).map((m) => [m.name, ipOf(m), m.labels])]).toEqual([3, [["redis", was, { team: "a" }]]]);
    });

    it("says what is left to do, and not to start over, while the machine is there", async () => {
      const was = ipOf(await redis());
      await stepIn();
      goesWrong = ({ command }) => (command.slice(1).join(" ") === "mask --off" ? { errors: "twincut-gate: no", code: 1 } : undefined);
      await expect(unprotect(client, "redis")).rejects.toThrow("redis has its address back, and still takes it for another one: twincut-gate: no. Take the gate away once more");
      goesWrong = () => undefined;
      await unprotect(client, "redis");
      expect([told.at(-1), (await client.machine.list()).map((m) => ipOf(m)), told.filter((t) => t.startsWith(`${was} halt`)).length]).toEqual([`${was} mask --off`, [was], 2]);
    });

    it("says whether there is a point", async () => {
      const keeper = await stepIn();
      expect(await keeper.hasPoint()).toBe(true);
      gate.points = [];
      expect(await keeper.hasPoint()).toBe(false);
    });
  });

  describe("with a second machine", () => {
    const standby = { ...options, standby: true };
    const second = async () => (await client.machine.list({ labels: { [SECOND_FOR]: "redis" } }))[0];
    const inStep = () => until(() => gate.second !== null);

    it("keeps one on another worker, lets it take over, and makes the next one", async () => {
      const keeper = await Keeper.protect(client, "redis", program, standby);
      const first = (await kept())!;
      await during(keeper, async () => {
        await inStep();
        const other = (await second())!;
        expect([first.on, other.on]).toEqual(["worker-1", "worker-2"]);
        expect(gate.masks).toEqual([`${ipOf(first)} as ${ipOf(other)}`]);
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
        expect(named("recovered")).toMatchObject([{ recovery: { second: true, from: "worker-1", to: "worker-2", age: 3 } }]);
        // It is the machine now, under its own address. It may speak to others once nothing is left of the first one.
        await until(() => gate.masks.includes(`${ipOf(first)} as ${ipOf(other)} open`));
        const machines = await client.machine.list({ labels: { [FOR]: "redis" } });
        expect(machines.map((m) => [m.id, m.name, m.labels])).toEqual([[other.id, "redis", { team: "a", [FOR]: "redis", [FACE]: ipOf(first) }]]);
        await inStep();
        expect((await second())?.on).toBe("worker-1");
        expect(gate.masks.at(-1)).toBe(`${ipOf(first)} as ${gate.second!.at}`);
      });
      expect(gate.heard.filter((h) => h.startsWith("restored"))).toEqual([]);
    });

    it("leaves nothing of the machine before it when the next one has the first address again", async () => {
      const keeper = await Keeper.protect(client, "redis", program, standby);
      const first = (await kept())!;
      const { net } = client.machine.device;
      await during(keeper, async () => {
        for (const n of [1, 2]) {
          await inStep();
          const other = (await second())!;
          if (n === 2) expect(ipOf(other)).toBe(ipOf(first));
          // Virtax gives whoever comes next the lowest address that is free.
          else vi.spyOn(client.machine.device, "net").mockImplementation((device) => net.call(client.machine.device, { ip: ipOf(first)!, ...device }));
          gate.state = "suspect";
          await until(() => named("recovered").length === n);
          await until(() => gate.masks.includes(`${ipOf(first)} as ${ipOf(other)} open`));
          expect((await client.machine.list({ labels: { [FOR]: "redis" } })).map((m) => m.id)).toEqual([other.id]);
        }
      });
    });

    it("brings each point back at the address that its machine had", async () => {
      const keeper = await Keeper.protect(client, "redis", program, { ...standby, keep: 9 });
      const [first, old] = [(await kept())!, gate.points[0]!];
      let at = "";
      await during(keeper, async () => {
        await inStep();
        at = gate.second!.at;
        gate.state = "suspect";
        await until(() => named("recovered").length === 1 && named("point").length === 2);
      });
      const lose = async (n: number) => {
        [gate.second, gate.state] = [null, "suspect"];
        await until(() => named("recovered").length === n);
      };
      await during(await Keeper.resume(client, "redis", { ...options, keep: 9 }), async () => {
        await lose(2);
        expect([gate.machine, ipOf(await kept())]).toEqual([at, at]);
        await until(() => gate.masks.filter((m) => m.endsWith("open")).length === 2);
        // The machine that is back has a point of its own soon, and that one is not wanted here.
        await until(() => named("point").some((e) => e.at >= named("recovered").at(-1)!.at));
        gate.points = [old];
        // Another address is taken if this one is not free soon, and that is not what this is about.
        await until(async () => !(await client.machine.list()).some((m) => ipOf(m) === ipOf(first)));
        await lose(3);
        expect([gate.machine, ipOf(await kept()), (await kept())?.labels]).toEqual([ipOf(first), ipOf(first), { team: "a", [FOR]: "redis" }]);
      });
      expect(named("recovered").map((e) => e.what === "recovered" && e.recovery.second)).toEqual([true, undefined, undefined]);
    });

    it("says so when the second one does not last, and goes back to a point", async () => {
      const keeper = await Keeper.protect(client, "redis", program, standby);
      await during(keeper, async () => {
        await inStep();
        const had = (await second())!.id;
        [gate.second, gate.secondWhy] = [null, "connection 3, output byte 7 differs"];
        await until(() => named("second-gone").length === 1);
        expect(named("second-gone")).toMatchObject([{ why: "connection 3, output byte 7 differs" }]);
        await until(async () => (await second())?.id !== had);
        gate.state = "suspect";
        await until(() => named("recovered").length === 1);
        expect(gate.heard.filter((h) => h.startsWith("restored"))).toHaveLength(1);
      });
    });

    it("goes on where a keeper died that had just let the second one take over", async () => {
      await during(await Keeper.protect(client, "redis", program, standby), inStep);
      const [first, other] = [(await kept())!, (await second())!];
      [gate.machine, gate.second] = [ipOf(other)!, null];
      await during(await resume(), () => until(() => gate.masks.some((m) => m.endsWith("open"))));
      expect((await client.machine.list({ labels: { [FOR]: "redis" } })).map((m) => m.id)).toEqual([other.id]);
      expect(await client.machine.list({ labels: { [SECOND_FOR]: "redis" } })).toEqual([]);
      expect(named("lost")).toEqual([]);
      await unprotect(client, "redis");
      gate = emptyGate();
      // A new gate has to know as whom it speaks.
      await protect();
      const known = JSON.parse(await client.machine.fs.readText((await theGate())!, "/twincut/kept.json"));
      expect([known.ip, known.face]).toEqual([ipOf(other), ipOf(first)]);
    });

    it("leaves none behind when everything is taken away", async () => {
      await during(await Keeper.protect(client, "redis", program, standby), inStep);
      await unprotect(client, "redis");
      expect((await client.machine.list()).map((m) => m.name)).toEqual(["redis"]);
      expect(await client.disk.list({ labels: { [FOR]: "redis" } })).toHaveLength(0);
    });
  });

  describe("with a mirror", () => {
    const mirrored = { ...program, mirror: true };
    type FakeWorker = { node: { worker: { name: string } } };
    /** The machine that the gate runs on, and those that say nothing any more. */
    let runsOn: string;
    let dead: Set<string>;
    /** Whether the gate's kernel was silent, and no gate had begun, when the point for the next one was taken. */
    let silent: string[];
    let seeds: string[][];
    const theMirror = async () => (await client.machine.list({ labels: { [MIRROR_FOR]: "redis" } }))[0];
    const address = (m: { devices: readonly { kind: string; ip?: string }[] } | undefined) => m?.devices.find((d) => d.kind === "net")?.ip;
    const text = (files: Map<string, FakeEntry>, path: string) => Buffer.from(files.get(path)?.bytes ?? []).toString();

    beforeEach(() => {
      [runsOn, dead, silent, seeds] = ["", new Set(), [], []];
      gate.mirror = "alone";
      answer = async (exec, files) => {
        if (dead.has(exec.machine)) return new Promise(() => undefined);
        if (exec.command[0] === "sh" || exec.command[0] === "sync") return {};
        // This runs in the second machine.
        if (exec.command[1] === "mask") return gate.exec(exec);
        if (exec.command[1] === "shut") {
          silent.push(exec.machine);
          return {};
        }
        if (!files.has("/twincut/run")) return { errors: "no gate runs here", code: 1 };
        if (exec.machine !== runsOn) {
          const from = text(files, "/twincut/mirror");
          if (from !== "none" && from !== gate.mirrorAt) {
            files.set("/twincut/out", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from(`the mirror at ${from} has no complete log`) });
            return { errors: "no gate runs here", code: 1 };
          }
          if (from !== "none") {
            const { points, mirrorAt } = gate;
            gate = Object.assign(emptyGate(), { points, mirrorAt, mirror: "whole", state: "lost" });
          }
          runsOn = exec.machine;
        }
        return gate.exec(exec);
      };
      // The cluster here does not keep files in points.
      let kept: [string, FakeEntry][] = [];
      const [capture, create] = [client.machine.capture.bind(client.machine), client.machine.create.bind(client.machine)];
      vi.spyOn(client.machine, "capture").mockImplementation((async (...args: Parameters<typeof capture>) => {
        if (args[1]?.name?.startsWith("redis-seed")) {
          const { id } = args[0] as { id: string };
          kept = [...cloud.files(id)];
          seeds.push([...kept.map(([path]) => path).filter((path) => path.startsWith("/twincut/")), ...silent.filter((s) => s === id)]);
        }
        return capture(...args);
      }) as never);
      vi.spyOn(client.machine, "create").mockImplementation((async (...args: Parameters<typeof create>) => {
        const made = await create(...args);
        if ((args[0].name === "redis-seed" || (args[0].name === "redis-gate" && !("command" in args[0]))) && "arrived" in made) for (const [path, entry] of kept) cloud.files(made.arrived.id).set(path, entry);
        return made;
      }) as never);
    });
    afterEach(() => void vi.restoreAllMocks());

    const protect = () => Keeper.protect(client, "redis", mirrored, options);
    /** Everything on it is gone, and the cluster knows. */
    const loseWorker = async (name: string) => {
      for (const m of await client.machine.list()) {
        if (m.on !== name) continue;
        dead.add(m.id);
        Object.defineProperty(cloud.state["machines"].get(m.id), "phase", { get: () => "PHASE_STOPPED", set: () => undefined });
        if (m.labels?.[MIRROR_FOR]) gate.mirror = "away";
      }
      cloud.state["members"].find((w: FakeWorker) => w.node.worker?.name === name).health = "HEALTH_DEAD";
    };
    const anotherWorker = (name: string) => void cloud.state["members"].push({ ...cloud.state["members"][0], node: { worker: { name, at: "10.0.0.13" } } });

    it("has a machine on another worker keep the log, and takes a point for the next gate before the first one begins", async () => {
      await during(await protect(), () => until(() => named("mirrored").length === 1));
      const [door, mirror] = [(await theGate())!, (await theMirror())!];
      expect([door.on, mirror.on, gate.mirrorAt]).toEqual(["worker-2", "worker-1", `${address(mirror)}:7000`]);
      expect(seeds).toEqual([["/twincut/kept.json", "/twincut/words.json", "/twincut/gate", "/twincut/key", "/twincut/run.new", door.id]]);
      expect(cloud.files(mirror.id).has("/twincut/gate")).toBe(true);
      expect(text(cloud.files(door.id), "/twincut/run")).toMatch(/^mirror=.*\n.*--resume\nexec .* --key \/twincut\/key --mirror \$mirror \$again\n$/);
    });

    it("leaves a mirror alone that joined right after the gate said that it has none", async () => {
      await during(await protect(), () => until(() => named("mirrored").length === 1));
      const mirror = (await theMirror())!;
      const keeper = await resume();
      const before = JSON.parse(gate.status()) as { mirror: string };
      await new Mirror(client, "redis", () => undefined).tend(keeper["gate"], { ...before, mirror: "alone" } as never, gate.keeper!);
      expect((await theMirror())?.id).toBe(mirror.id);
      expect(await count(MIRROR_FOR)).toBe(1);
    });

    it("gives the gate, its mirror, and all that come after them one key, and says it nowhere else", async () => {
      anotherWorker("worker-3");
      const key = (m?: { id: string }) => Buffer.from(cloud.files(m!.id).get("/twincut/key")?.bytes ?? []);
      const keeper = await protect();
      const first = key(await theGate());
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        expect([first.length, key(await theMirror())]).toEqual([32, first]);
        await client.machine.stop((await theMirror())!, { force: true, wait: true });
        await until(() => named("mirrored").length === 2);
        expect(key(await theMirror())).toEqual(first);
        await loseWorker("worker-2");
        await until(() => named("recovered").length === 1);
        expect(key(await theGate())).toEqual(first);
      });
      expect(cloud.files((await theMirror())!.id).get("/twincut/key")!.mode! & 0o777).toBe(0o600);
      const said = JSON.stringify([events, gate.heard, await client.machine.list(), await client.point.list(), await client.disk.list()]);
      for (const as of ["hex", "base64", "base64url", "latin1"] as const) expect(said).not.toContain(first.toString(as));
      await unprotect(client, "redis");
      await protect();
      expect(key(await theGate())).not.toEqual(first);
    });

    it("goes on with a gate that was made without a key, and says why it gets no mirror", async () => {
      const keeper = await protect();
      const files = cloud.files((await theGate())!.id);
      const made = await keeper.gate.made();
      files.delete("/twincut/key");
      files.set("/twincut/run", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from(text(files, "/twincut/run").replace(" --key /twincut/key", "")) });
      const next = await Keeper.resume(client, "redis", options);
      // Nobody can ask for a key, so its absence is nothing that differs.
      expect(await next.gate.made()).toEqual(made);
      await during(next, async () => {
        await until(() => named("no-mirror").length === 1);
        await client.machine.stop((await kept())!, { force: true, wait: true });
        await until(() => named("recovered").length === 1);
      });
      expect(named("no-mirror")[0]!.why).toMatch(/^the key for the mirror is not on the gate's machine: /);
      expect([await theMirror(), gate.mirror]).toEqual([undefined, "alone"]);
    });

    it("puts the mirror where neither the gate nor the machine is, if there is such a worker", async () => {
      anotherWorker("worker-3");
      await during(await protect(), () => until(() => named("mirrored").length === 1));
      expect([(await kept())!.on, (await theGate())!.on, (await theMirror())!.on].sort()).toEqual(["worker-1", "worker-2", "worker-3"]);
    });

    it("says why when it cannot look after the mirror, once", async () => {
      const keeper = await protect();
      const tend = vi.spyOn(keeper["mirror"], "tend").mockRejectedValue(new Error("the cluster does not answer"));
      await during(keeper, () => until(() => tend.mock.calls.length > 2));
      expect(named("no-mirror")).toMatchObject([{ why: "the cluster does not answer" }]);
    });

    it("has another mirror when somebody took the log and no other gate is there", async () => {
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        const [door, old] = [(await theGate())!.id, (await theMirror())!.id];
        gate.mirror = "fenced";
        await until(() => named("mirrored").length === 2);
        expect([(await theGate())!.id, (await theMirror())!.id === old, await count(MIRROR_FOR)]).toEqual([door, false, 1]);
      });
      // The fake gate complains if the old mirror is still there when it is told to go on without one.
      expect(gate.heard.filter((h) => h.startsWith("mirror"))).toEqual([expect.stringMatching(/^mirror 10/), "mirror none", expect.stringMatching(/^mirror 10/)]);
      expect(named("no-mirror")).toMatchObject([{ why: "another gate took the log from the mirror and is not there any more" }]);
      expect(named("gate-lost")).toEqual([]);
    });

    it("takes a gate away when another one goes on with its log", async () => {
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        const old = (await theGate())!;
        const { arrived: next } = (await client.machine.create(
          { name: "redis-gate", labels: old.labels!, on: old.on, from: await client.image.oci("docker.io/library/alpine:3.20"), devices: [client.machine.device.net({ network: net })] },
          { wait: true },
        )) as unknown as { arrived: OciMachine };
        for (const [path, entry] of cloud.files(old.id)) cloud.files(next.id).set(path, entry);
        cloud.files(next.id).set("/twincut/mirror", { type: "ENTRY_TYPE_FILE", bytes: Buffer.from(gate.mirrorAt) });
        gate.mirror = "fenced";
        await until(() => named("recovered").length === 1);
        expect([keeper.gate.machine.id, (await client.machine.list({ labels: { [GATE_FOR]: "redis" } })).map((m) => m.id)]).toEqual([next.id, [next.id]]);
      });
      expect(events.map((e) => e.what).filter((what) => /gate|mirror|given/.test(what))).toEqual(["mirrored", "gate-lost", "gate-back"]);
    });

    it("makes another gate at the same address when the gate's worker is gone, and brings the machine back", async () => {
      const keeper = await protect();
      const before = (await theGate())!;
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        await loseWorker("worker-2");
        await until(() => named("recovered").length === 1);
      });
      const after = (await theGate())!;
      expect([address(after), after.on, after.id === before.id, await count(GATE_FOR)]).toEqual([address(before), "worker-1", false, 1]);
      expect(events.map((e) => e.what).filter((what) => /gate|lost|recovered|given/.test(what))).toEqual(["gate-lost", "gate-back", "lost", "recovered"]);
      expect(text(cloud.files(after.id), "/twincut/mirror")).toBe(gate.mirrorAt);
      expect(keeper.gate.machine.id).toBe(after.id);
    });

    it.each([false, true])("makes another gate also where the processor is older than any that the last one has seen (and the first try fails: %s)", async (fails) => {
      const keeper = await protect();
      const before = (await theGate())!;
      const create = client.machine.create.bind(client.machine) as (options: CreateMachine, waiting?: Waiting) => Promise<Arrival>;
      let [tries, rooms] = [0, 0];
      vi.spyOn(client.machine, "create").mockImplementation((async (options: CreateMachine, waiting: Waiting) => {
        // The client asks itself once more while it waits.
        if (options.name === "redis-seed" && waiting?.wait && ++rooms === 1 && fails) throw new VirtaxError({ class: "exhausted", code: "no-room" } as never);
        // What was captured on an older one does.
        if (options.name !== "redis-gate" || options.on !== "worker-1" || seeds.length > 1) return create(options, waiting);
        tries++;
        const { id } = (await create(options)) as unknown as Machine;
        Object.assign(cloud.state["machines"].get(id), { phase: "PHASE_STOPPED", waiting: "processor 0: this host's processor lacks features the machine uses: leaf 0x7.0 Edx 0x3c14000" });
        return new Promise((_, reject) => waiting.signal!.addEventListener("abort", () => reject(waiting.signal!.reason as Error)));
      }) as never);
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        await loseWorker("worker-2");
        await until(() => named("recovered").length === 1);
      });
      const after = (await theGate())!;
      expect([address(after), after.on, tries, rooms]).toEqual([address(before), "worker-1", fails ? 2 : 1, fails ? 2 : 1]);
      // Its kernel was silent as well, before the point was taken, and no gate had begun there.
      expect(seeds[1]!.slice(0, -1)).toEqual(seeds[0]!.slice(0, -1));
      expect(silent.at(-1)).toBe(seeds[1]!.at(-1));
      const labels = { [SEED_FOR]: "redis" };
      const [point, ...more] = await client.point.list({ labels });
      const held = Object.values(point!.disks);
      expect([more, await client.machine.list({ labels }), (await client.disk.list({ labels })).filter((d) => !held.includes(d.id))]).toEqual([[], [], []]);
      await unprotect(client, "redis");
      expect((await client.machine.list()).map((m) => m.name)).toEqual(["redis"]);
      expect([await client.point.list(), await client.disk.list({ labels })]).toEqual([[], []]);
    }, 20_000);

    it("tells the next gate where the machine is once a second one took over, and then has a second one again", async () => {
      anotherWorker("worker-3");
      const first = address(await redis());
      const keeper = await Keeper.protect(client, "redis", mirrored, { ...options, standby: true });
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1 && gate.second !== null);
        const second = gate.second!.at;
        gate.state = "suspect";
        await until(() => named("recovered").length === 1 && named("second").length === 2 && named("point").length === 2);
        await loseWorker("worker-2");
        await until(() => named("recovered").length === 2);
        const next = JSON.parse(text(cloud.files((await theGate())!.id), "/twincut/kept.json"));
        expect([next.ip, next.face, gate.machine]).toEqual([second, first, second]);
        await until(() => gate.second !== null);
      });
      expect(named("second-gone")).toEqual([]);
    }, 20_000);

    it("makes another gate also when the last one is lost between two questions", async () => {
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        const exec = client.machine.exec.bind(client.machine);
        const asked = vi.spyOn(client.machine, "exec").mockImplementation(async (machine, words, how) => {
          if (words[2] === "hold") {
            asked.mockRestore();
            await loseWorker("worker-2");
          }
          return exec(machine, words, how);
        });
        await until(() => named("recovered").length === 1);
      });
      expect(named("gate-lost")).toHaveLength(1);
    });

    it("goes on without a mirror that is gone, and then has another one", async () => {
      anotherWorker("worker-3");
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        await loseWorker((await theMirror())!.on);
        await until(() => named("mirrored").length === 2);
      });
      expect(gate.heard.filter((h) => h.startsWith("mirror"))).toEqual([expect.stringMatching(/^mirror 10/), "mirror none", expect.stringMatching(/^mirror 10/)]);
      expect(named("no-mirror")).toMatchObject([{ why: expect.stringMatching(/stopped|gone/) }]);
      expect((await theMirror())!.on).not.toBe((await theGate())!.on);
      expect(await count("twincut-spent")).toBe(0);
    });

    it("waits a while for a mirror that says nothing", async () => {
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        const first = (await theMirror())!.id;
        gate.mirror = "away";
        await new Promise((r) => setTimeout(r, 1500));
        gate.mirror = "whole";
        await new Promise((r) => setTimeout(r, 1500));
        expect([gate.mirrorAt === "none", (await theMirror())?.id]).toEqual([false, first]);
        gate.mirror = "away";
        const began = Date.now();
        await until(() => gate.mirror === "alone");
        expect(Date.now() - began).toBeGreaterThan(2900);
      });
    }, 20_000);

    it("never makes a gate from a mirror that the last one went on without", async () => {
      const keeper = await protect();
      const door = address(await theGate());
      const running = keeper.run();
      await until(() => named("mirrored").length === 1);
      const place = vi.spyOn(client.node, "list");
      await client.machine.stop((await theMirror())!, { force: true, wait: true });
      gate.mirror = "away";
      // No other one can be made meanwhile.
      const create = vi.spyOn(client.machine, "create").mockImplementation(() => Promise.reject(noRoom()));
      await until(() => gate.mirror === "alone");
      await loseWorker("worker-2");
      expect(await running).toBe("given-up");
      expect(named("given-up")).toMatchObject([{ why: "the gate's machine is lost, and nobody else has its log" }]);
      create.mockRestore();
      place.mockRestore();
      expect([await isKept(client, "redis"), await count(GATE_FOR), await count(MIRROR_FOR), (await client.point.list({ labels: { [SEED_FOR]: "redis" } })).length]).toEqual([false, 0, 0, 0]);
      // The machine runs on, and gets a new gate at the old address when somebody asks for one.
      [gate, runsOn] = [Object.assign(emptyGate(), { mirror: "alone" }), ""];
      await protect();
      expect(address(await theGate())).toBe(door);
    });

    it("gives up when the mirror did not have all of the log yet", async () => {
      const keeper = await protect();
      const running = keeper.run();
      await until(() => named("mirrored").length === 1);
      gate.mirrorAt = "10.9.9.9:7000";
      await loseWorker("worker-2");
      expect(await running).toBe("given-up");
      expect(await count(GATE_FOR)).toBe(0);
    });

    it("makes one gate when two keepers find the last one lost", async () => {
      const first = await protect();
      const other = await Keeper.resume(client, "redis", options);
      const running = [first.run(), other.run()];
      await until(() => named("mirrored").length === 1);
      await loseWorker("worker-2");
      await until(() => named("recovered").length === 1 && named("gate-back").length === 2);
      [first, other].forEach((k) => k.stop());
      expect(await Promise.all(running)).toEqual(["stopped", "stopped"]);
      expect([await count(GATE_FOR), new Set([first.gate.machine.id, other.gate.machine.id]).size]).toEqual([1, 1]);
    }, 20_000);

    it.each(["took the old gate away", "made the machine of the next one"])("goes on where a keeper died that %s", async (step) => {
      const keeper = await protect();
      const door = address(await theGate());
      await during(keeper, () => until(() => named("mirrored").length === 1));
      await loseWorker("worker-2");
      if (step.startsWith("took")) {
        await client.machine.remove((await theGate())!, { disks: "all" });
        expect(await isKept(client, "redis")).toBe(true);
      } else {
        vi.spyOn(client.machine.fs, "rename").mockRejectedValueOnce(new Error("the keeper died"));
        await expect(Keeper.resume(client, "redis", options)).rejects.toThrow("the keeper died");
        expect(await count(GATE_FOR)).toBe(1);
      }
      await during(await Keeper.protect(client, "redis", mirrored, options), () => until(() => named("recovered").length === 1));
      expect([address(await theGate()), await count(GATE_FOR), named("protected").length]).toEqual([door, 1, 1]);
    });

    it("moves the mirror away from the gate's worker once there is another one", async () => {
      const keeper = await protect();
      await during(keeper, async () => {
        await until(() => named("mirrored").length === 1);
        await loseWorker("worker-2");
        await until(() => named("recovered").length === 1);
        expect((await theMirror())!.on).toBe((await theGate())!.on);
        anotherWorker("worker-3");
        await until(async () => (await theMirror())?.on === "worker-3" && gate.mirror === "whole");
      });
    });

    it("takes the mirror and the point for the next gate away as well", async () => {
      await during(await protect(), () => until(() => named("mirrored").length === 1));
      await unprotect(client, "redis");
      expect((await client.machine.list()).map((m) => m.name)).toEqual(["redis"]);
      expect(await client.point.list()).toEqual([]);
      for (const label of [GATE_FOR, MIRROR_FOR]) expect(await client.disk.list({ labels: { [label]: "redis" } })).toEqual([]);
    });

    it("starts over without what the mirror has", async () => {
      await during(await protect(), () => until(() => named("mirrored").length === 1));
      const old = (await theMirror())!.id;
      gate.state = "refused";
      setTimeout(() => void (gate = Object.assign(emptyGate(), { mirror: "alone" })), 0);
      await startOver(client, "redis", mirrored, options);
      expect([await count(GATE_FOR), await count(MIRROR_FOR), named("gate-lost").length]).toEqual([1, 0, 0]);
      expect((await client.machine.list()).map((m) => m.id)).not.toContain(old);
    });
  });

  describe("with keepers in the cluster", () => {
    const words = ["keep", "redis", "--port", "6379", "--in-cluster"];
    const staffed = (more: Partial<ConstructorParameters<typeof Staff>[2]> = {}) => ({
      ...options,
      staff: new Staff(client, "redis", { program: new Uint8Array([2]), words, files: { "twincut-gate": new Uint8Array([3]) }, api: "10.9.9.9", key: "the key", ...more }),
    });
    const staff = async () => (await client.machine.list({ labels: { [KEEPER_FOR]: "redis" } })).filter((m): m is OciMachine => m.kind === "oci");
    const places = async () => (await staff()).map((m) => m.on).sort();
    const isStaffed = (times = 1) => () => named("staffed").length >= times;

    it("has two of them on different workers, with the key as a secret and a way to the API alone", async () => {
      await during(await Keeper.protect(client, "redis", program, staffed()), () => until(isStaffed()));
      expect(named("staffed")).toMatchObject([{ on: ["worker-1", "worker-2"] }]);
      const [store, ...others] = await client.secret.listStores();
      expect(others).toEqual([]);
      for (const one of await staff()) {
        expect(one.env).toMatchObject({ VIRTAX_API: "10.9.9.9", VIRTAX_API_KEY: { store: store!.id, name: "api-key" } });
        expect(JSON.stringify(one)).not.toContain("the key");
        expect(one.args.slice(-words.length)).toEqual(words);
        expect(one.devices.find((d) => d.kind === "net")).toMatchObject({
          egress: [
            { action: "allow", to: "10.9.9.9/32", protocol: "tcp", ports: [7400] },
            { action: "deny", to: "0.0.0.0/0" },
          ],
        });
        expect([...(await client.machine.fs.read(one, "/twincut/keeper.mjs"))]).toEqual([2]);
        expect([...(await client.machine.fs.read(one, "/twincut/twincut-gate"))]).toEqual([3]);
      }
    });

    it("leaves no disk behind each time that one of them cannot be made", async () => {
      const create = client.machine.create.bind(client.machine) as (...a: unknown[]) => unknown;
      let tries = 0;
      const spy = vi.spyOn(client.machine, "create").mockImplementation(((...a: [{ name: string }]) => (a[0].name === "redis-keeper" && ++tries ? Promise.reject(new VirtaxError({ class: "exhausted", code: "no-room" })) : create(...a))) as never);
      await during(await Keeper.protect(client, "redis", program, staffed()), () => until(() => tries > 0));
      await new Promise((r) => setTimeout(r, 50));
      expect(await client.disk.list({ labels: { [KEEPER_FOR]: "redis" } })).toEqual([]);
      spy.mockRestore();
    });

    it("leaves no disk behind when the key cannot be written down", async () => {
      const keeper = await Keeper.protect(client, "redis", program, staffed());
      const stores = vi.spyOn(client.secret, "listStores").mockRejectedValue(new Error("no secrets today"));
      await during(keeper, () => until(() => named("short-staffed").length > 0));
      expect(stores).toHaveBeenCalled();
      expect(await client.disk.list({ labels: { [KEEPER_FOR]: "redis" } })).toEqual([]);
      stores.mockRestore();
    });

    it("leaves them at work when there is nothing to start over", async () => {
      await during(await Keeper.protect(client, "redis", program, staffed()), () => until(isStaffed()));
      const door = (await theGate())!;
      await client.machine.stop(door, { force: true, wait: true });
      await client.machine.remove(door);
      await expect(startOver(client, "redis", program, options)).rejects.toThrow(/only its gate is gone/);
      expect(await staff()).toHaveLength(2);
    });

    describe("when the API is a name", () => {
      const named = { api: "https://api.example.com" };
      const reached = async () => (await staff()).map((m) => m.devices.find((d) => d.kind === "net")!.egress);
      const only = (...to: string[]) => [...to.map((ip) => ({ action: "allow", to: `${ip}/32`, protocol: "tcp", ports: [443] })), { action: "deny", to: "0.0.0.0/0" }];

      it("lets them reach the addresses that it has, and goes with it when it gets others", async () => {
        let addresses = ["203.0.113.5", "203.0.113.4"];
        const { staff: keepers, ...rest } = staffed({ ...named, resolve: async (host) => (host === "api.example.com" ? addresses : []) });
        const first = await Keeper.protect(client, "redis", program, { ...rest, staff: keepers });
        await during(first, async () => {
          await until(isStaffed());
          expect(await reached()).toEqual([only("203.0.113.4", "203.0.113.5"), only("203.0.113.4", "203.0.113.5")]);
          addresses = ["203.0.113.6"];
          keepers["nextLookup"] = 0;
          // Those from before may still be used by whoever has asked a while ago.
          await until(async () => JSON.stringify(await reached()) === JSON.stringify(Array(2).fill(only("203.0.113.4", "203.0.113.5", "203.0.113.6"))));
        });
        const next = staffed({ ...named, resolve: async () => (addresses.length > 0 ? addresses : Promise.reject(new Error("ENOTFOUND"))) });
        await during(await Keeper.resume(client, "redis", next), async () => {
          // It was not there when these were seen.
          await until(() => next.staff["reach"].size === 3);
          for (const ip of ["203.0.113.4", "203.0.113.5"]) next.staff["reach"].set(ip, Date.now() - 2 * 3_600_000);
          addresses = [];
          next.staff["nextLookup"] = 0;
          await until(() => next.staff["nextLookup"] > 0);
          expect((await reached())[0]).toHaveLength(4);
          addresses = ["203.0.113.6"];
          next.staff["nextLookup"] = 0;
          await until(async () => JSON.stringify(await reached()) === JSON.stringify(Array(2).fill(only("203.0.113.6"))));
        });
      }, 20_000);

      it.each<[string, () => Promise<string[]>, RegExp]>([
        ["has no address", () => Promise.reject(new Error("getaddrinfo ENOTFOUND api.example.com")), /ENOTFOUND/],
        ["has none that a machine can reach", () => Promise.resolve(["127.0.0.1"]), /127\.0\.0\.1.*a machine would look for it in itself/],
        ["has more than fit into its rules", () => Promise.resolve(Array.from({ length: 32 }, (_, i) => `203.0.113.${i}`)), /32 addresses/],
      ])("makes none when it %s", async (_, resolve, why) => {
        const keepers = staffed({ ...named, resolve });
        await expect(keepers.staff.findApi()).rejects.toThrow(why);
        await during(await Keeper.protect(client, "redis", program, keepers), () => until(() => events.some((e) => e.what === "short-staffed")));
        expect(await staff()).toEqual([]);
      });
    });

    it("makes another in place of one that stopped, and of one whose worker is gone", async () => {
      const third = { ...cloud.state["members"][1], node: { worker: { name: "worker-3", at: "10.0.0.13" } } };
      cloud.state["members"].push(third);
      await during(await Keeper.protect(client, "redis", program, staffed()), async () => {
        await until(isStaffed());
        // The machine is on the first worker and its gate on the second.
        expect(await places()).toEqual(["worker-2", "worker-3"]);
        const [one] = await staff();
        await client.machine.stop(one!, { force: true, wait: true });
        await until(async () => (await staff()).length === 2 && !(await staff()).some((m) => m.id === one!.id));
        third.health = "HEALTH_DEAD";
        await until(async () => (await places()).join() === "worker-1,worker-2");
      });
      expect(await client.secret.listStores()).toHaveLength(1);
    }, 20_000);

    it("moves one of two that are on the same worker once there is another worker", async () => {
      const [, second] = cloud.state["members"];
      const moved = vi.spyOn(client.machine, "move");
      const keeper = await Keeper.protect(client, "redis", program, staffed());
      second.health = "HEALTH_DEAD";
      await during(keeper, async () => {
        await until(isStaffed());
        expect(await places()).toEqual(["worker-1", "worker-1"]);
        const before = (await staff()).map((m) => m.id).sort();
        second.health = "HEALTH_ALIVE";
        await until(isStaffed(2));
        expect([await places(), (await staff()).map((m) => m.id).sort()]).toEqual([["worker-1", "worker-2"], before]);
        expect(named("keeper-moved")).toMatchObject([{ from: "worker-1", to: "worker-2" }]);
        // One that cannot be moved is made again.
        const [one] = (await staff()).filter((m) => m.on === "worker-2");
        await client.machine.move(one!, { to: "worker-1" });
        moved.mockResolvedValueOnce({ calledOff: one!, doing: "move", why: "no room" });
        await until(async () => (await places()).join() === "worker-1,worker-2" && !(await staff()).every((m) => before.includes(m.id)));
        expect(named("short-staffed")).toMatchObject([{ why: "a keeper did not move to worker-2: no room" }]);
      });
    }, 20_000);

    it("does not wait for ever for one that is to be made, or to move", async () => {
      const [, second] = cloud.state["members"];
      const never = () => new Promise<never>(() => undefined);
      const keeper = await Keeper.protect(client, "redis", program, staffed({ patience: 300 }));
      vi.spyOn(client.machine.fs, "mkdir").mockImplementationOnce(never);
      second.health = "HEALTH_DEAD";
      await during(keeper, async () => {
        // It is made again after five seconds.
        await until(isStaffed()).catch(() => until(isStaffed()));
        expect(named("short-staffed")).toMatchObject([{ why: "it took longer than 0.3 s to make a keeper" }]);
        const before = (await staff()).map((m) => m.id);
        vi.spyOn(client.machine, "move").mockImplementationOnce(never);
        second.health = "HEALTH_ALIVE";
        await until(async () => (await places()).join() === "worker-1,worker-2" && !(await staff()).every((m) => before.includes(m.id)));
        expect(named("short-staffed").at(-1)).toMatchObject({ why: "it took longer than 0.3 s to move a keeper" });
      });
    }, 20_000);

    it("takes one away that is there too many, and not one of those on different workers", async () => {
      await during(await Keeper.protect(client, "redis", program, staffed()), () => until(isStaffed()));
      const [one] = await staff();
      await client.machine.create({ name: "redis-keeper", labels: one!.labels!, on: one!.on, from: await client.image.oci("docker.io/library/redis:7.4-alpine"), devices: [client.machine.device.net({ network: net })] }, { wait: true });
      expect(await staff()).toHaveLength(3);
      await during(await Keeper.resume(client, "redis", staffed()), () => until(async () => (await staff()).length === 2));
      expect(await places()).toEqual(["worker-1", "worker-2"]);
    });

    it("takes away one whose maker died before it had its program", async () => {
      const keeper = await Keeper.protect(client, "redis", program, staffed({ count: 1 }));
      vi.spyOn(client.machine.fs, "rename").mockImplementationOnce(() => new Promise(() => undefined));
      void staffed({ count: 1 }).staff.tend((await client.machine.list({ name: "redis-gate" }))[0] as OciMachine, undefined, () => undefined);
      await until(async () => (await staff()).length === 1);
      const [half] = await staff();
      vi.useFakeTimers({ toFake: ["Date"] });
      try {
        await during(keeper, async () => {
          // It is seen once more before its time is up.
          for (let n = 0; n < 200 && named("staffed").length === 0; n++) {
            vi.advanceTimersByTime(6_000);
            await new Promise((r) => setTimeout(r, 20));
          }
          expect(named("staffed")).toHaveLength(1);
          expect((await staff()).map((m) => m.id)).not.toContain(half!.id);
        });
      } finally {
        vi.useRealTimers();
      }
    });

    it("takes them away first, with the key", async () => {
      await during(await Keeper.protect(client, "redis", program, staffed()), () => until(isStaffed()));
      await unprotect(client, "redis");
      expect((await client.machine.list()).map((m) => m.name)).toEqual(["redis"]);
      expect([await client.secret.listStores(), await client.disk.list({ labels: { [KEEPER_FOR]: "redis" } })]).toEqual([[], []]);
    });
  });
});
