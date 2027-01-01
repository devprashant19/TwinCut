import type { Client, NodeName, OciMachine, OciPoint } from "virtax";
import type { Gate } from "./gate.js";
import { metBy, netOf, reason, type GateStatus, type Kept } from "./gate.js";
import { place } from "./place.js";
import type { Seat } from "./seat.js";

/** One that was in step for this long says that the next one is worth making at once. */
const STEADY_MS = 60_000;

/** After one that did not last, the next one waits: first this long, and four times as long each time. */
const AGAIN_MS = 1_000;
const AGAIN_MOST_MS = 600_000;

/** How long a copy may take to come up and to be asked, in milliseconds. */
const UP_MS = 30_000;

export type SecondEvent =
  | { readonly what: "second"; readonly point: string; readonly address: string; readonly on: NodeName; readonly took: Readonly<Record<string, number>> }
  | { readonly what: "second-gone"; readonly why: string };

/**
 * A second machine that does everything again beside the first one, on another worker and at an address of its own. The
 * gate gives it the first one's place when that is lost. Nothing depends on it: without it the points are there.
 */
export class Second {
  private since: number | undefined;
  private tries = 0;
  private next = 0;
  private making: Promise<void> | undefined;
  /** What it is being made from. That has to stay for so long. */
  from: string | undefined;

  constructor(
    private readonly client: Client,
    /** It may be another one later. */
    private readonly gate: () => Gate,
    private readonly id: string,
    private readonly tell: (event: SecondEvent) => void,
  ) {}

  get busy(): boolean {
    return this.making !== undefined;
  }

  /** Makes one if there is none, and takes away what is left of one that the gate gave up. */
  tend(status: GateStatus, seat: Seat, point: (name: string) => Promise<OciPoint | undefined>): void {
    if (this.making || status.state !== "live") return;
    if (status.second) {
      // Another keeper may have made it.
      this.since ??= Date.now();
      return;
    }
    if (this.since !== undefined) {
      this.gone(status.second_why ?? "it was given up", seat);
      return;
    }
    const name = status.points.findLast((p) => p.ready)?.name;
    if (!name || Date.now() < this.next) return;
    this.from = name;
    this.making = this.make(name, seat, point)
      .then(() => undefined, (error: unknown) => this.gone(reason(error), seat))
      .finally(() => {
        this.making = undefined;
        this.from = undefined;
      });
  }

  /** Makes one from this very point, whatever is there now, and says at which address it is. */
  async instead(name: string, seat: Seat, find: (name: string) => Promise<OciPoint | undefined>): Promise<string> {
    await this.making;
    this.from = name;
    const making = this.make(name, seat, find);
    this.making = making.then(() => undefined, () => undefined).finally(() => {
      this.making = undefined;
      this.from = undefined;
    });
    return making;
  }

  /** It has the first one's place, or went with it. The next one is made as soon as there is a point. */
  over(): void {
    this.since = undefined;
    this.next = 0;
    this.tries = 0;
  }

  private gone(why: string, seat: Seat): void {
    const lasted = this.since !== undefined && Date.now() - this.since > STEADY_MS;
    this.tries = lasted ? 0 : this.tries + 1;
    this.next = Date.now() + (lasted ? 0 : Math.min(AGAIN_MOST_MS, AGAIN_MS * 4 ** (this.tries - 1)));
    this.since = undefined;
    this.tell({ what: "second-gone", why });
    void seat.clearSecond().catch(() => undefined);
  }

  private async make(name: string, seat: Seat, find: (name: string) => Promise<OciPoint | undefined>): Promise<string> {
    const began = performance.now();
    const took: Record<string, number> = {};
    const lap = (step: string) => void (took[step] = Math.round(performance.now() - began));
    await seat.clearSecond();
    const [point, first, gate] = await Promise.all([find(name), seat.taken(), this.client.machine.get(this.gate().machine)]);
    if (!point || !first) throw new Error(point ? "there is no first machine" : `${name} is not there any more`);
    const copies = await seat.copies(point);
    lap("copied");
    const wish = { needs: point.needs, memory: point.shape.memory, apart: [first.on, gate.on] };
    const made = await seat.startSecond(copies, (full) => place(this.client, { ...wish, full }));
    const at = netOf(made).ip;
    lap("started");
    // It cannot say a word yet: the network does not know the address that its connections have.
    await this.gate().command("expect", at, "by", this.id);
    await this.wear(made, seat.kept);
    lap("masked");
    await this.gate().command("follow", name, "at", at, "by", this.id);
    for (const end = Date.now() + UP_MS; ; await new Promise((r) => setTimeout(r, 20))) {
      const { second, second_why, state } = await this.gate().status();
      if (second?.at !== at) throw new Error(second_why ?? "it was given up");
      if (second.state === "following") break;
      if (state !== "live" || Date.now() > end) throw new Error("it did not answer in time");
    }
    lap("in_step");
    this.since = Date.now();
    this.tell({ what: "second", point: name, address: at, on: made.on, took });
    return at;
  }

  /**
   * Lets a copy at another address go on as the machine it was: its kernel changes the addresses. Until it is `open`, it
   * reaches nobody but the gate, so nothing it does counts twice.
   */
  async wear(machine: OciMachine, kept: Kept, open = false): Promise<void> {
    await mask(this.client, await this.gate().lend(machine), machine, { ...kept, gate: this.gate().address }, open);
  }
}

/** The same for one that has the gate's program already. */
export async function mask(client: Client, program: string, machine: OciMachine, kept: Kept, open: boolean): Promise<void> {
  const own = netOf(machine).ip;
  const words = [program, "mask", "--as", kept.face ?? kept.ip, "--own", own, "--gate", kept.gate!, ...metBy(kept), ...(open ? ["--open"] : [])];
  for (const end = Date.now() + UP_MS; ; await new Promise((r) => setTimeout(r, 50))) {
    const { code, errors } = await client.machine.exec(machine, words, { user: "root", timeout: 10 });
    if (code === 0) return;
    const why = Buffer.from(errors).toString().trim();
    // Its system takes the new address a moment after it went on.
    if (!why.includes("has the address") || Date.now() > end) throw new Error(`the copy cannot keep its address: ${why}`);
  }
}
