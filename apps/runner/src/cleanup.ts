import crypto from "node:crypto";
import type { TwinCutJournal } from "@twincut/db";
import type { MetricsRegistry, StructuredLogger } from "@twincut/telemetry";
import {
  diffInventory,
  type InventoryDiff,
  type OwnedInventorySnapshot,
  type OwnershipToken,
  type VirtaxProvider,
} from "@twincut/virtax";
import type { PythonGuestHarness } from "./guest-bridge.js";

export interface CleanupTargets {
  runId: string;
  trialId?: string;
  generation?: number;
  machineIds: string[];
  diskIds: string[];
  networkIds: string[];
  pointIds: string[];
}

export interface ReconciliationReport {
  runId: string;
  dryRun: boolean;
  applied: boolean;
  ambiguousOperations: number;
  activeResourcesFound: number;
  actionsPlanned: string[];
  actionsApplied: string[];
  quarantinedIds: string[];
  inventoryDiff: InventoryDiff;
}

export class CleanupCoordinator {
  constructor(
    private readonly provider: VirtaxProvider,
    private readonly journal: TwinCutJournal | null,
    private readonly cluster: string,
    private readonly logger: StructuredLogger,
    private readonly metrics: MetricsRegistry,
    private readonly harness?: PythonGuestHarness,
  ) {}

  async captureBaseline(): Promise<OwnedInventorySnapshot> {
    return this.provider.listOwned({});
  }

  async disposeTrialResources(targets: CleanupTargets): Promise<{ clean: boolean; uncertain: string[] }> {
    const uncertain: string[] = [];
    const baseOwnership: OwnershipToken = {
      cluster: this.cluster,
      runId: targets.runId,
      ...(targets.trialId ? { trialId: targets.trialId } : {}),
      operationLabel: `cleanup-${targets.trialId ?? targets.runId}`,
    };

    // 1. Stop & remove owned VMs
    for (const machineId of targets.machineIds) {
      try {
        if (this.journal && targets.generation !== undefined) {
          await this.journal.setResourceRemovalState(this.cluster, "machine", machineId, "REMOVING");
        }
        await this.provider.stop(
          { machineId, force: false, graceSeconds: 3 },
          { ownership: { ...baseOwnership, operationLabel: `stop-${machineId}` } },
        );
        if (this.harness) {
          await this.harness.stop(machineId);
        }
        await this.provider.remove(
          { machineId, removeDisks: "all" },
          { ownership: { ...baseOwnership, operationLabel: `rm-${machineId}` } },
        );
        if (this.journal && targets.generation !== undefined) {
          await this.journal.setResourceRemovalState(this.cluster, "machine", machineId, "REMOVED");
        }
      } catch (err) {
        uncertain.push(`machine:${machineId}`);
        this.logger.warn("cleanup_machine_uncertain", {
          runId: targets.runId,
          trialId: targets.trialId,
          errorCode: "CLEANUP_UNCERTAIN",
          detail: err instanceof Error ? err.message : String(err),
        });
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "machine", machineId, "UNCERTAIN");
        }
      }
    }

    // 2. Remove owned networks after membership is empty
    for (const networkId of targets.networkIds) {
      try {
        await this.provider.removeNetwork(
          { networkId },
          { ownership: { ...baseOwnership, operationLabel: `rm-net-${networkId}` } },
        );
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "network", networkId, "REMOVED");
        }
      } catch (err) {
        uncertain.push(`network:${networkId}`);
        this.logger.warn("cleanup_network_uncertain", {
          runId: targets.runId,
          trialId: targets.trialId,
          detail: err instanceof Error ? err.message : String(err),
        });
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "network", networkId, "UNCERTAIN");
        }
      }
    }

    // 3. Remove points before frozen snapshot disks so disk-held-by-point is released
    for (const pointId of targets.pointIds) {
      try {
        await this.provider.removePoint(
          { pointId },
          { ownership: { ...baseOwnership, operationLabel: `rm-pt-${pointId}` } },
        );
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "point", pointId, "REMOVED");
        }
      } catch (err) {
        uncertain.push(`point:${pointId}`);
        this.logger.warn("cleanup_point_uncertain", {
          runId: targets.runId,
          trialId: targets.trialId,
          detail: err instanceof Error ? err.message : String(err),
        });
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "point", pointId, "UNCERTAIN");
        }
      }
    }

    // 4. Remove remaining owned disks after VMs and points are gone
    for (const diskId of targets.diskIds) {
      try {
        await this.provider.removeDisk(
          { diskId },
          { ownership: { ...baseOwnership, operationLabel: `rm-disk-${diskId}` } },
        );
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "disk", diskId, "REMOVED");
        }
      } catch (err) {
        uncertain.push(`disk:${diskId}`);
        this.logger.warn("cleanup_disk_uncertain", {
          runId: targets.runId,
          trialId: targets.trialId,
          detail: err instanceof Error ? err.message : String(err),
        });
        if (this.journal) {
          await this.journal.setResourceRemovalState(this.cluster, "disk", diskId, "UNCERTAIN");
        }
      }
    }

    this.metrics.setResidualResources(uncertain.length);
    return { clean: uncertain.length === 0, uncertain };
  }

  async reconcileRun(
    baseline: OwnedInventorySnapshot,
    runId: string,
    options: { dryRun?: boolean; apply?: boolean } = {},
  ): Promise<ReconciliationReport> {
    const dryRun = options.apply ? false : (options.dryRun ?? true);
    const apply = options.apply === true;
    this.metrics.incrementReconciliation();

    const current = await this.provider.listOwned({});
    const runOwned = await this.provider.listOwned({ runId });
    const actionsPlanned: string[] = [];
    const actionsApplied: string[] = [];
    const quarantinedIds: string[] = [];

    // Check ambiguous operations in journal if attached
    let ambiguousOpsCount = 0;
    if (this.journal) {
      const amb = await this.journal.listAmbiguousOperations(runId);
      ambiguousOpsCount = amb.length;
      for (const op of amb) {
        const matches = [
          ...runOwned.machines.filter((m) => m.labels["twincut.op"] === op.operation_label).map((m) => m.id),
          ...runOwned.networks.filter((n) => n.labels["twincut.op"] === op.operation_label).map((n) => n.id),
          ...runOwned.disks.filter((d) => d.labels["twincut.op"] === op.operation_label).map((d) => d.id),
          ...runOwned.points.filter((p) => p.labels["twincut.op"] === op.operation_label).map((p) => p.id),
        ];
        if (matches.length > 1) {
          quarantinedIds.push(...matches);
          actionsPlanned.push(`QUARANTINE duplicate matches for op=${op.operation_label}: ${matches.join(",")}`);
        } else if (matches.length === 1) {
          actionsPlanned.push(`ADOPT & CLEAN op=${op.operation_label} externalId=${matches[0]}`);
          if (apply) {
            await this.journal.completeOperation(op.id, "RECONCILED", matches[0]!);
            actionsApplied.push(`RECONCILED op=${op.operation_label}`);
          }
        } else {
          actionsPlanned.push(`VERIFY ABSENT op=${op.operation_label} (0 matches -> safe reconcile)`);
          if (apply) {
            await this.journal.completeOperation(op.id, "RECONCILED", null);
            actionsApplied.push(`RECONCILED absent op=${op.operation_label}`);
          }
        }
      }
    }

    for (const m of runOwned.machines) {
      actionsPlanned.push(`dispose machine ${m.id} (${m.name})`);
    }
    for (const d of runOwned.disks) {
      actionsPlanned.push(`dispose disk ${d.id} (${d.name})`);
    }
    for (const p of runOwned.points) {
      actionsPlanned.push(`dispose point ${p.id}`);
    }
    for (const n of runOwned.networks) {
      actionsPlanned.push(`dispose network ${n.id} (${n.name})`);
    }

    if (apply && quarantinedIds.length === 0) {
      const disposed = await this.disposeTrialResources({
        runId,
        machineIds: runOwned.machines.map((m) => m.id),
        diskIds: runOwned.disks.map((d) => d.id),
        pointIds: runOwned.points.map((p) => p.id),
        networkIds: runOwned.networks.map((n) => n.id),
      });
      if (disposed.clean) {
        actionsApplied.push(
          `disposed machines=${runOwned.machines.length} disks=${runOwned.disks.length} points=${runOwned.points.length} networks=${runOwned.networks.length}`,
        );
      }
    }

    const after = await this.provider.listOwned({});
    const diff = diffInventory(baseline, after, runId);
    this.metrics.setResidualResources(
      diff.residualOwnedMachines.length +
        diff.residualOwnedDisks.length +
        diff.residualOwnedPoints.length +
        diff.residualOwnedNetworks.length,
    );

    return {
      runId,
      dryRun,
      applied: apply,
      ambiguousOperations: ambiguousOpsCount,
      activeResourcesFound:
        current.machines.filter((m) => m.labels["twincut.run"] === runId).length +
        current.disks.filter((d) => d.labels["twincut.run"] === runId).length +
        current.points.filter((p) => p.labels["twincut.run"] === runId).length +
        current.networks.filter((n) => n.labels["twincut.run"] === runId).length,
      actionsPlanned,
      actionsApplied,
      quarantinedIds,
      inventoryDiff: diff,
    };
  }
}

export function newOperationLabel(runId: string, action: string): string {
  return `${runId.slice(0, 8)}-${action}-${crypto.randomBytes(4).toString("hex")}`;
}
