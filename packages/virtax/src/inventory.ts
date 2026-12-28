import type { RuntimeConfig } from "@twincut/contracts";
import { ProviderError } from "./errors.js";
import { FakeVirtaxProvider } from "./fake.js";
import type { OwnedInventorySnapshot, VirtaxProvider } from "./provider.js";
import { RealVirtaxProvider } from "./real.js";

export interface InventoryDiff {
  residualOwnedMachines: string[];
  residualOwnedDisks: string[];
  residualOwnedPoints: string[];
  residualOwnedNetworks: string[];
  missingForeignSentinels: string[];
  clean: boolean;
}

export function createVirtaxProvider(
  config: RuntimeConfig,
  options?: { allowFakeInLocal?: boolean; fakeProvider?: FakeVirtaxProvider },
): VirtaxProvider {
  if (config.TWINCUT_MODE === "live") {
    if (options?.fakeProvider) {
      throw new ProviderError(
        "SIMULATION_NOT_ALLOWED_IN_LIVE",
        "Refused to route a live run to FakeVirtaxProvider",
      );
    }
    if (!config.VIRTAX_API || !config.VIRTAX_API_KEY) {
      throw new ProviderError(
        "CONFIG_ERROR",
        "Live mode requires VIRTAX_API and VIRTAX_API_KEY",
      );
    }
    return new RealVirtaxProvider({
      endpoint: config.VIRTAX_API,
      apiKey: config.VIRTAX_API_KEY,
    });
  }
  return options?.fakeProvider ?? new FakeVirtaxProvider();
}

export function diffInventory(
  baseline: OwnedInventorySnapshot,
  current: OwnedInventorySnapshot,
  runId: string,
): InventoryDiff {
  const isOwnedByRun = (labels: Record<string, string>) => labels["twincut.run"] === runId;

  const residualOwnedMachines = current.machines
    .filter((m) => isOwnedByRun(m.labels))
    .map((m) => m.id);
  const residualOwnedDisks = current.disks
    .filter((d) => isOwnedByRun(d.labels))
    .map((d) => d.id);
  const residualOwnedPoints = current.points
    .filter((p) => isOwnedByRun(p.labels))
    .map((p) => p.id);
  const residualOwnedNetworks = current.networks
    .filter((n) => isOwnedByRun(n.labels))
    .map((n) => n.id);

  const currentMachineIds = new Set(current.machines.map((m) => m.id));
  const currentNetIds = new Set(current.networks.map((n) => n.id));
  const missingForeignSentinels: string[] = [];
  for (const m of baseline.machines) {
    if (!isOwnedByRun(m.labels) && !currentMachineIds.has(m.id)) {
      missingForeignSentinels.push(m.id);
    }
  }
  for (const n of baseline.networks) {
    if (!isOwnedByRun(n.labels) && !currentNetIds.has(n.id)) {
      missingForeignSentinels.push(n.id);
    }
  }

  return {
    residualOwnedMachines,
    residualOwnedDisks,
    residualOwnedPoints,
    residualOwnedNetworks,
    missingForeignSentinels,
    clean:
      residualOwnedMachines.length === 0 &&
      residualOwnedDisks.length === 0 &&
      residualOwnedPoints.length === 0 &&
      residualOwnedNetworks.length === 0 &&
      missingForeignSentinels.length === 0,
  };
}
