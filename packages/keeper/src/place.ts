import type { Client, NodeName, OciMachine } from "virtax";

/**
 * The worker for a machine that is about to be made: apart from its other half, so that one of the two outlives
 * the loss of a worker, and rather where it was, since its memory is there already. The cluster itself would
 * place it without knowing of either.
 */
export async function place(client: Client, needs: OciMachine["needs"], apart?: NodeName, rather?: NodeName): Promise<NodeName | undefined> {
  const workers = (await client.node.list({ kind: "worker", membership: "serving" })).filter(
    (w) => w.health !== "dead" && w.placement !== "excluded" && (!w.has || w.has.architecture === needs.architecture),
  );
  const cost = (name: NodeName) => (name === apart ? 2 : 0) + (name === rather ? 0 : 1);
  const room = (w: (typeof workers)[number]) => (w.memoryTotal ?? 0) - (w.memoryGiven ?? 0);
  return workers.sort((a, b) => cost(a.name) - cost(b.name) || room(b) - room(a))[0]?.name;
}
