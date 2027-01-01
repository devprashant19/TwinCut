import crypto from "node:crypto";
import type { GuestActor, GuestRequest, GuestResponse } from "@twincut/contracts";
import { sdkVersion } from "virtax";
import { ProviderError, type ProviderErrorCode } from "./errors.js";
import type {
  DiskDeviceSpec,
  MachineRecord,
  NetworkRecord,
  OperationOptions,
  OwnedInventorySnapshot,
  OwnershipToken,
  PointRecord,
  VirtaxProvider,
} from "./provider.js";

export type FaultAction =
  | "createNetwork"
  | "bootFixture"
  | "capture"
  | "inspectPoint"
  | "cloneDisk"
  | "restore"
  | "inspectMachine"
  | "execControl"
  | "stop"
  | "remove"
  | "removeDisk"
  | "removePoint"
  | "removeNetwork";

export interface InjectedFault {
  action: FaultAction;
  code: ProviderErrorCode;
  message: string;
  createSideEffectBeforeFail?: boolean;
  onAttempt?: number;
}

export type GuestExecHandler = (
  machine: MachineRecord,
  actor: GuestActor,
  request: GuestRequest,
  allMachines: ReadonlyMap<string, MachineRecord>,
) => Promise<GuestResponse>;

interface StoredDisk extends DiskDeviceSpec {
  id: string;
  frozen: boolean;
  labels: Record<string, string>;
}

export class FakeVirtaxProvider implements VirtaxProvider {
  readonly kind = "virtax-fake" as const;
  readonly sdkVersion = sdkVersion;

  private readonly clusterName: string;
  private readonly networks = new Map<string, NetworkRecord & { labels: Record<string, string> }>();
  private readonly disks = new Map<string, StoredDisk>();
  private readonly machines = new Map<string, MachineRecord>();
  private readonly points = new Map<string, PointRecord>();
  private readonly faults: InjectedFault[] = [];
  private readonly attemptCounters = new Map<string, number>();
  private seq = 0;
  private execHandler?: GuestExecHandler;

  constructor(options?: { clusterName?: string; execHandler?: GuestExecHandler }) {
    this.clusterName = options?.clusterName ?? "fake-local";
    this.execHandler = options?.execHandler;
  }

  setExecHandler(handler: GuestExecHandler): void {
    this.execHandler = handler;
  }

  injectFault(fault: InjectedFault): void {
    this.faults.push(fault);
  }

  clearFaults(): void {
    this.faults.length = 0;
  }

  seedSentinel(sentinel: { machineName?: string; networkName?: string }): {
    machineId: string;
    networkId: string;
  } {
    const netId = this.nextId("net");
    this.networks.set(netId, {
      id: netId,
      name: sentinel.networkName ?? "foreign-sentinel-net",
      range: "10.99.0.0/24",
      egressDenied: true,
      providerKind: this.kind,
      labels: { "foreign.owner": "sentinel" },
    });
    const bootDiskId = this.nextId("disk");
    this.disks.set(bootDiskId, {
      id: bootDiskId,
      name: "boot",
      diskId: bootDiskId,
      kind: "boot",
      frozen: false,
      labels: { "foreign.owner": "sentinel" },
    });
    const mId = this.nextId("vm");
    this.machines.set(mId, {
      id: mId,
      name: sentinel.machineName ?? "foreign-sentinel-vm",
      phase: "running",
      networkId: netId,
      privateIp: "10.99.0.2",
      egressDenied: true,
      hasPublicRoute: false,
      cpus: 1,
      memoryBytes: 512 * 1024 * 1024,
      disks: [{ name: "boot", diskId: bootDiskId, kind: "boot" }],
      labels: { "foreign.owner": "sentinel" },
      providerKind: this.kind,
    });
    return { machineId: mId, networkId: netId };
  }

  private nextId(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${this.seq}_${crypto.randomBytes(3).toString("hex")}`;
  }

  private labels(ownership: OwnershipToken): Record<string, string> {
    return {
      "twincut.managed": "true",
      "twincut.cluster": ownership.cluster,
      "twincut.run": ownership.runId,
      "twincut.op": ownership.operationLabel,
      ...(ownership.trialId ? { "twincut.trial": ownership.trialId } : {}),
      ...(ownership.actor ? { "twincut.actor": ownership.actor } : {}),
    };
  }

  private maybeFail(action: FaultAction, options?: OperationOptions): InjectedFault | undefined {
    if (options?.signal?.aborted) {
      throw new ProviderError("ABORTED", `Aborted ${action}`, {
        operationLabel: options.ownership.operationLabel,
      });
    }
    const count = (this.attemptCounters.get(action) ?? 0) + 1;
    this.attemptCounters.set(action, count);
    const idx = this.faults.findIndex(
      (f) => f.action === action && (f.onAttempt === undefined || f.onAttempt === count),
    );
    if (idx < 0) return undefined;
    const [fault] = this.faults.splice(idx, 1);
    if (!fault) return undefined;
    if (!fault.createSideEffectBeforeFail) {
      throw new ProviderError(fault.code, fault.message, {
        retryable: fault.code === "OUTCOME_UNKNOWN" || fault.code === "UNAVAILABLE",
        operationLabel: options?.ownership.operationLabel,
      });
    }
    return fault;
  }

  async createNetwork(
    input: { name: string; range?: string },
    options: OperationOptions,
  ): Promise<NetworkRecord> {
    const postFail = this.maybeFail("createNetwork", options);
    const id = this.nextId("net");
    const rec: NetworkRecord & { labels: Record<string, string> } = {
      id,
      name: input.name,
      range: input.range ?? `10.${10 + (this.seq % 200)}.0.0/24`,
      egressDenied: true,
      providerKind: this.kind,
      labels: this.labels(options.ownership),
    };
    this.networks.set(id, rec);
    if (postFail) {
      throw new ProviderError(postFail.code, postFail.message, {
        retryable: true,
        operationLabel: options.ownership.operationLabel,
        observedExternalId: id,
      });
    }
    return rec;
  }

  async bootFixture(
    input: {
      name: string;
      imageRef: string;
      networkId: string;
      dataDiskSizeBytes?: number;
      env?: Record<string, string>;
    },
    options: OperationOptions,
  ): Promise<MachineRecord> {
    const postFail = this.maybeFail("bootFixture", options);
    const net = this.networks.get(input.networkId);
    if (!net) {
      throw new ProviderError("MISSING", `Network ${input.networkId} not found`);
    }
    const labels = this.labels(options.ownership);
    const bootId = this.nextId("disk");
    const disks: DiskDeviceSpec[] = [{ name: "boot", diskId: bootId, kind: "boot" }];
    this.disks.set(bootId, { ...disks[0]!, id: bootId, frozen: false, labels });
    if (input.dataDiskSizeBytes && input.dataDiskSizeBytes > 0) {
      const dataId = this.nextId("disk");
      const dataDisk: DiskDeviceSpec = {
        name: "data",
        diskId: dataId,
        kind: "block",
        mountAt: "/var/lib/twincut",
      };
      this.disks.set(dataId, { ...dataDisk, id: dataId, frozen: false, labels });
      disks.push(dataDisk);
    }
    const id = this.nextId("vm");
    const ipOctet = 10 + (this.machines.size % 230);
    const prefix = (net.range ?? "10.10.0.0/24").split(".").slice(0, 3).join(".");
    const machine: MachineRecord = {
      id,
      name: input.name,
      phase: "running",
      networkId: net.id,
      privateIp: `${prefix}.${ipOctet}`,
      egressDenied: true,
      hasPublicRoute: false,
      cpus: 1,
      memoryBytes: 512 * 1024 * 1024,
      disks,
      labels,
      providerKind: this.kind,
    };
    this.machines.set(id, machine);
    if (postFail) {
      throw new ProviderError(postFail.code, postFail.message, {
        retryable: true,
        operationLabel: options.ownership.operationLabel,
        observedExternalId: id,
      });
    }
    return machine;
  }

  async capture(
    input: { machineId: string; pointName: string },
    options: OperationOptions,
  ): Promise<PointRecord> {
    this.maybeFail("capture", options);
    const m = this.machines.get(input.machineId);
    if (!m) throw new ProviderError("MISSING", `Machine ${input.machineId} not found`);
    const frozenDisks: DiskDeviceSpec[] = m.disks.map((d) => {
      const snapId = this.nextId("snap");
      const snap: StoredDisk = {
        ...d,
        id: snapId,
        diskId: snapId,
        frozen: true,
        labels: { ...this.labels(options.ownership), "twincut.source_disk": d.diskId },
      };
      this.disks.set(snapId, snap);
      return { name: d.name, diskId: snapId, kind: d.kind, ...(d.mountAt ? { mountAt: d.mountAt } : {}) };
    });
    const ptId = this.nextId("pt");
    const point: PointRecord = {
      id: ptId,
      ofMachineId: m.id,
      ready: true,
      cpus: m.cpus,
      memoryBytes: m.memoryBytes,
      disks: frozenDisks,
      networkName: "eth0",
      labels: this.labels(options.ownership),
      readinessMs: 2.5,
      providerKind: this.kind,
    };
    this.points.set(ptId, point);
    return point;
  }

  async inspectPoint(input: { pointId: string }, options: OperationOptions): Promise<PointRecord> {
    this.maybeFail("inspectPoint", options);
    const pt = this.points.get(input.pointId);
    if (!pt) throw new ProviderError("MISSING", `Point ${input.pointId} not found`);
    return pt;
  }

  async cloneDisk(
    input: { diskId: string; name: string },
    options: OperationOptions,
  ): Promise<DiskDeviceSpec> {
    this.maybeFail("cloneDisk", options);
    const orig = this.disks.get(input.diskId);
    if (!orig) throw new ProviderError("MISSING", `Disk ${input.diskId} not found`);
    const id = this.nextId("disk");
    const copy: StoredDisk = {
      id,
      diskId: id,
      name: input.name,
      kind: orig.kind,
      ...(orig.mountAt ? { mountAt: orig.mountAt } : {}),
      frozen: false,
      labels: this.labels(options.ownership),
    };
    this.disks.set(id, copy);
    return { name: copy.name, diskId: id, kind: copy.kind, ...(copy.mountAt ? { mountAt: copy.mountAt } : {}) };
  }

  async restore(
    input: { name: string; point: PointRecord; networkId: string; netName?: string },
    options: OperationOptions,
  ): Promise<MachineRecord> {
    const postFail = this.maybeFail("restore", options);
    const net = this.networks.get(input.networkId);
    if (!net) throw new ProviderError("MISSING", `Network ${input.networkId} not found`);
    const bootDisk = input.point.disks.find((d) => d.kind === "boot" || d.name === "boot");
    if (!bootDisk) {
      throw new ProviderError("MALFORMED_DEVICE_LAYOUT", `Point ${input.point.id} missing boot disk`);
    }
    const labels = this.labels(options.ownership);
    const copiedDisks: DiskDeviceSpec[] = [];
    try {
      for (const d of input.point.disks) {
        const cloned = await this.cloneDisk(
          { diskId: d.diskId, name: `${input.name}-${d.name}` },
          options,
        );
        copiedDisks.push({
          name: d.name,
          diskId: cloned.diskId,
          kind: d.kind,
          ...(d.mountAt ? { mountAt: d.mountAt } : {}),
        });
      }
    } catch (err) {
      // Clean up partially copied disks on failure
      for (const partial of copiedDisks) {
        this.disks.delete(partial.diskId);
      }
      throw new ProviderError("PARTIAL_DISK_COPY", `Partial disk copy failure: ${String(err)}`, {
        cause: err,
      });
    }

    const id = this.nextId("vm");
    const ipOctet = 10 + (this.machines.size % 230);
    const prefix = (net.range ?? "10.10.0.0/24").split(".").slice(0, 3).join(".");
    const rec: MachineRecord = {
      id,
      name: input.name,
      phase: "running",
      networkId: net.id,
      privateIp: `${prefix}.${ipOctet}`,
      egressDenied: true,
      hasPublicRoute: false,
      cpus: input.point.cpus,
      memoryBytes: input.point.memoryBytes,
      disks: copiedDisks,
      labels,
      providerKind: this.kind,
    };
    this.machines.set(id, rec);
    if (postFail) {
      throw new ProviderError(postFail.code, postFail.message, {
        retryable: true,
        operationLabel: options.ownership.operationLabel,
        observedExternalId: id,
      });
    }
    return rec;
  }

  async inspectMachine(input: { machineId: string }, options: OperationOptions): Promise<MachineRecord> {
    this.maybeFail("inspectMachine", options);
    const m = this.machines.get(input.machineId);
    if (!m) throw new ProviderError("MISSING", `Machine ${input.machineId} not found`);
    return m;
  }

  async execControl(
    input: { machineId: string; actor: GuestActor; request: GuestRequest },
    options: OperationOptions,
  ): Promise<GuestResponse> {
    this.maybeFail("execControl", options);
    const m = this.machines.get(input.machineId);
    if (!m) throw new ProviderError("MISSING", `Machine ${input.machineId} not found`);
    if (!this.execHandler) {
      throw new ProviderError("CONFIG_ERROR", "FakeVirtaxProvider has no execHandler bound");
    }
    return this.execHandler(m, input.actor, input.request, this.machines);
  }

  async listOwned(filter: { runId?: string; trialId?: string }): Promise<OwnedInventorySnapshot> {
    const matches = (labels: Record<string, string>) => {
      if (filter.runId && labels["twincut.run"] !== filter.runId) return false;
      if (filter.trialId && labels["twincut.trial"] !== filter.trialId) return false;
      return true;
    };
    return {
      capturedAtUtc: new Date().toISOString(),
      cluster: this.clusterName,
      providerKind: this.kind,
      machines: [...this.machines.values()]
        .filter((m) => matches(m.labels))
        .map((m) => ({ id: m.id, name: m.name, phase: m.phase, labels: { ...m.labels } })),
      disks: [...this.disks.values()]
        .filter((d) => matches(d.labels))
        .map((d) => ({ id: d.id, name: d.name, frozen: d.frozen, labels: { ...d.labels } })),
      points: [...this.points.values()]
        .filter((p) => matches(p.labels))
        .map((p) => ({ id: p.id, name: p.id, ready: p.ready, labels: { ...p.labels } })),
      networks: [...this.networks.values()]
        .filter((n) => matches(n.labels))
        .map((n) => ({ id: n.id, name: n.name, labels: { ...n.labels } })),
    };
  }

  async stop(
    input: { machineId: string; force?: boolean; graceSeconds?: number },
    options: OperationOptions,
  ): Promise<void> {
    this.maybeFail("stop", options);
    const m = this.machines.get(input.machineId);
    if (!m) return;
    this.machines.set(input.machineId, { ...m, phase: "stopped" });
  }

  async remove(
    input: { machineId: string; removeDisks?: "none" | "boot" | "all" },
    options: OperationOptions,
  ): Promise<{ removedMachineId: string; removedDiskIds: string[]; remainingDiskIds: string[] }> {
    this.maybeFail("remove", options);
    const m = this.machines.get(input.machineId);
    if (!m) {
      return { removedMachineId: input.machineId, removedDiskIds: [], remainingDiskIds: [] };
    }
    this.machines.delete(input.machineId);
    const mode = input.removeDisks ?? "all";
    const removedDiskIds: string[] = [];
    const remainingDiskIds: string[] = [];
    for (const d of m.disks) {
      if (mode === "all" || (mode === "boot" && d.kind === "boot")) {
        this.disks.delete(d.diskId);
        removedDiskIds.push(d.diskId);
      } else {
        remainingDiskIds.push(d.diskId);
      }
    }
    return { removedMachineId: input.machineId, removedDiskIds, remainingDiskIds };
  }

  async removeDisk(input: { diskId: string }, options: OperationOptions): Promise<void> {
    this.maybeFail("removeDisk", options);
    this.disks.delete(input.diskId);
  }

  async removePoint(input: { pointId: string }, options: OperationOptions): Promise<void> {
    this.maybeFail("removePoint", options);
    this.points.delete(input.pointId);
  }

  async removeNetwork(input: { networkId: string }, options: OperationOptions): Promise<void> {
    this.maybeFail("removeNetwork", options);
    const inUse = [...this.machines.values()].some((m) => m.networkId === input.networkId);
    if (inUse) {
      throw new ProviderError("CONFLICT", `Network ${input.networkId} still has active members`);
    }
    this.networks.delete(input.networkId);
  }

  async close(): Promise<void> {}
}
