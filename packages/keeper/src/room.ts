import type { Bytes, Client } from "virtax";

/**
 * The room in the cluster's storage pool.
 *
 * A point freezes what the machine has written to its disk since the last one. Virtax does not put such pieces together again:
 * each takes at least one place of 64 MiB, usually two, and keeps them until the disk is gone, also when the point has
 * long been removed. So a machine that writes a little all the time takes some 128 MiB of the pool with every point. Once the pool is
 * full, no machine on it can write, and that is worse than what the points are for.
 *
 * So points become rarer as the room gets less: with half of the last quarter left they are 4 times as far apart, and with
 * a quarter of it 16 times. What would be gone in 48 minutes at the usual pace lasts for most of a day.
 */
export class Room {
  private left = Infinity;
  private whole = 1;
  private asked = 0;
  private asking = false;
  private told = 1;

  constructor(
    private readonly client: Client,
    private readonly tell: (left: Bytes, times: number) => void,
  ) {}

  /** How many times as long as usual the next point can wait. */
  get times(): number {
    const plenty = this.whole / PLENTY;
    return this.left >= plenty ? 1 : Math.min(MOST, (plenty / Math.max(this.left, 1)) ** 2);
  }

  /** Looks again, but not often. Nobody has to wait for it. */
  look(): void {
    if (this.asking || Date.now() - this.asked < LOOK_MS) return;
    [this.asking, this.asked] = [true, Date.now()];
    void this.ask()
      // As long as nothing else is known, it is as it was.
      .catch(() => undefined)
      .finally(() => (this.asking = false));
  }

  private async ask(): Promise<void> {
    const { volumes, reserve } = await this.client.cluster.pool();
    const sum = (of: "size" | "used") => volumes.reduce((n, v) => n + v[of], 0);
    // What is kept for what is new cannot be written to by a disk that is there.
    [this.whole, this.left] = [Math.max(1, sum("size") - reserve), Math.max(0, sum("size") - sum("used") - reserve)];
    const { times } = this;
    // It is said once, and again each time that it has become twice as bad.
    if (times === 1) this.told = 1;
    else if (this.told === 1 || times >= 2 * this.told) this.tell(this.left, (this.told = times));
  }
}

/** With more than one part in this many free, there is plenty. */
const PLENTY = 4;
const MOST = 256;
const LOOK_MS = 5_000;
