import type { GuestActor, GuestRequest, GuestResponse } from "@twincut/contracts";

export type ProviderKind = "virtax-real" | "virtax-fake";

export interface OwnershipToken {
  cluster: string;
  runId: string;
  trialId?: string;
  actor?: GuestActor;
  operationLabel: string;
}

export interface OperationOptions {
  ownership: OwnershipToken;
  deadlineMs?: number;
  signal?: AbortSignal;
}

export interface NetworkRecord {
  id: string;
  name: string;
  range?: string;
  egressDenied: boolean;
  providerKind: ProviderKind;
}

export interface DiskDeviceSpec {
  name: string;
  diskId: string;
  kind: "boot" | "block";
  mountAt?: string;
}

export interface MachineRecord {
  id: string;
  name: string;
  phase: "stopped" | "running" | "paused" | "hibernated";
  networkId: string;
  privateIp: string;
  egressDenied: boolean;
  hasPublicRoute: boolean;
  cpus: number;
  memoryBytes: number;
  disks: DiskDeviceSpec[];
  labels: Record<string, string>;
  providerKind: ProviderKind;
}

export interface PointRecord {
  id: string;
  ofMachineId: string;
  ready: boolean;
  cpus: number;
  memoryBytes: number;
  disks: DiskDeviceSpec[];
  networkName: string;
  labels: Record<string, string>;
  readinessMs: number;
  providerKind: ProviderKind;
}

export interface OwnedInventorySnapshot {
  capturedAtUtc: string;
  cluster: string;
  providerKind: ProviderKind;
  machines: Array<{ id: string; name: string; phase: string; labels: Record<string, string> }>;
  disks: Array<{ id: string; name: string; frozen: boolean; labels: Record<string, string> }>;
  points: Array<{ id: string; name: string; ready: boolean; labels: Record<string, string> }>;
  networks: Array<{ id: string; name: string; labels: Record<string, string> }>;
}

export interface VirtaxProvider {
  readonly kind: ProviderKind;
  readonly sdkVersion: string;

  createNetwork(
    input: { name: string; range?: string },
    options: OperationOptions,
  ): Promise<NetworkRecord>;

  bootFixture(
    input: {
      name: string;
      imageRef: string;
      networkId: string;
      dataDiskSizeBytes?: number;
      env?: Record<string, string>;
    },
    options: OperationOptions,
  ): Promise<MachineRecord>;

  capture(
    input: { machineId: string; pointName: string },
    options: OperationOptions,
  ): Promise<PointRecord>;

  inspectPoint(
    input: { pointId: string },
    options: OperationOptions,
  ): Promise<PointRecord>;

  cloneDisk(
    input: { diskId: string; name: string },
    options: OperationOptions,
  ): Promise<DiskDeviceSpec>;

  restore(
    input: {
      name: string;
      point: PointRecord;
      networkId: string;
      netName?: string;
    },
    options: OperationOptions,
  ): Promise<MachineRecord>;

  inspectMachine(
    input: { machineId: string },
    options: OperationOptions,
  ): Promise<MachineRecord>;

  execControl(
    input: {
      machineId: string;
      actor: GuestActor;
      request: GuestRequest;
    },
    options: OperationOptions,
  ): Promise<GuestResponse>;

  listOwned(
    filter: { runId?: string; trialId?: string },
    options?: Partial<OperationOptions>,
  ): Promise<OwnedInventorySnapshot>;

  stop(
    input: { machineId: string; force?: boolean; graceSeconds?: number },
    options: OperationOptions,
  ): Promise<void>;

  remove(
    input: { machineId: string; removeDisks?: "none" | "boot" | "all" },
    options: OperationOptions,
  ): Promise<{ removedMachineId: string; removedDiskIds: string[]; remainingDiskIds: string[] }>;

  removeDisk(input: { diskId: string }, options: OperationOptions): Promise<void>;
  removePoint(input: { pointId: string }, options: OperationOptions): Promise<void>;
  removeNetwork(input: { networkId: string }, options: OperationOptions): Promise<void>;
  close(): Promise<void>;
}
