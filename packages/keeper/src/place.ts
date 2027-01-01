import type { Client, NodeName, OciMachine } from "virtax";

export interface Wish {
  readonly needs: OciMachine["needs"];
  /** In bytes. */
  readonly memory: number;
  /** Where its other halves are, so that one outlives the loss of a worker. The first one matters most. */
  readonly apart?: readonly NodeName[];
  /** Where it was: its memory is there already. */
  readonly rather?: NodeName | undefined;
  /** Where a copy took too long to catch up, since it is far from the gate. Any other one is better, also the gate's own. */
  readonly far?: ReadonlySet<NodeName>;
  /** Those that had no room when they were asked. */
  readonly full?: ReadonlySet<NodeName>;
}

/**
 * The worker for a machine that is about to be made. The cluster itself would place it without knowing of its
 * other half. When no worker seems to have room, none is named, and the cluster decides.
 */
export async function place(client: Client, { needs, memory, apart = [], rather, far, full }: Wish): Promise<NodeName | undefined> {
  const workers = await client.node.list({ kind: "worker", membership: "serving" });
  // A worker gives its machines twice the memory it has, unless it says otherwise.
  const times = (w: (typeof workers)[number]) => (w.overcommit === "disabled" ? 1 : (w.overcommit ?? 2));
  const room = (w: (typeof workers)[number]) => (w.memoryTotal === undefined ? Infinity : w.memoryTotal * times(w) - (w.memoryGiven ?? 0));
  const near = (name: NodeName) => apart.reduce((sum, other, i) => sum + (other === name ? 2 ** (apart.length - i) : 0), 0);
  const cost = (name: NodeName) => near(name) + (name === rather ? 0 : 1) + (far?.has(name) ? 2 ** (apart.length + 2) : 0);
  return workers
    .filter((w) => w.health !== "dead" && w.placement !== "excluded" && (!w.has || w.has.architecture === needs.architecture))
    .filter((w) => !full?.has(w.name) && room(w) >= memory)
    .sort((a, b) => cost(a.name) - cost(b.name) || (room(b) === room(a) ? 0 : room(b) - room(a)))[0]?.name;
}
