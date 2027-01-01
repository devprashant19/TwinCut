/** The servers of a cluster for the tests that lose one of them: how that is done, and what tells them apart. */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Client, Health, NodeName } from "virtax";
import { sleep, table } from "./cloud.js";

/** Whether they are really apart (servers.sh), or containers on this one (cluster.sh). */
export const apart = process.argv.includes("servers");
const script = fileURLToPath(new URL(apart ? "servers.sh" : "cluster.sh", import.meta.url));

export type Loss = "kill" | "cut" | "off";
export const LOST: Readonly<Record<Loss, string>> = { kill: apart ? "reset at once" : "killed", cut: "cut off from the network", off: "powered off for good" };
export const cluster = (what: Loss | "join", worker: NodeName): void => void execFileSync(script, [what, worker], { stdio: "inherit" });

/** After a reset, a server has another boot id. */
export interface Server {
  readonly name: string;
  readonly gone?: true;
  readonly place: string;
  readonly hardware: string;
  readonly boot_id: string;
  readonly up_since: string;
  readonly kernel: string;
  readonly processor: string;
  readonly processors: number;
  readonly round_trip_ms: Readonly<Record<string, number>>;
}
/** Containers on one server have nothing to say here. */
export const who = (): Server[] => (apart ? (JSON.parse(execFileSync(script, ["who"], { encoding: "utf8" })) as Server[]) : []);

export const serversTable = (servers: readonly Server[]): string =>
  table(
    ["Server", "Where", "Hardware", "Processor", "Round trip to the others"],
    servers.map((w) => [w.name, w.place, `\`${w.hardware}\``, `${w.processors} x ${w.processor}`, Object.entries(w.round_trip_ms).map(([to, ms]) => `${to} ${ms.toFixed(1)} ms`).join(", ")]),
  );

/** When the cluster called which worker dead, or alive again. */
export class Calls {
  private readonly heard: { worker: NodeName; health: Health; at: number }[] = [];
  private readonly over = new AbortController();

  constructor(private readonly client: Client) {
    void this.listen();
  }

  private async listen(): Promise<void> {
    while (!this.over.signal.aborted) {
      try {
        for await (const e of this.client.events.watch({ signal: this.over.signal })) {
          if (e.what !== "node-health") continue;
          console.log(JSON.stringify(e));
          this.heard.push({ worker: e.node, health: e.health, at: Date.now() });
        }
      } catch {
        // The way to the cluster is gone for a moment.
      }
      await sleep(200);
    }
  }

  /** In milliseconds after `since`. One that was reset may be back before anyone calls it dead. */
  dead(worker: NodeName, since: number): { worker_dead_ms?: number } {
    const call = this.heard.find((h) => h.worker === worker && h.health === "dead" && h.at >= since);
    return call ? { worker_dead_ms: call.at - since } : {};
  }

  stop(): void {
    this.over.abort();
  }
}
