import { GuestResponseSchema, type GuestResponse } from "@twincut/contracts";
import {
  connect,
  id,
  sdkVersion,
  type Client,
  type Device,
  type Machine,
  type OciPoint,
  type Point,
} from "virtax";
import { mapVirtaxSdkError, ProviderError, withJitteredRetry } from "./errors.js";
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

function ownershipLabels(ownership: OwnershipToken): Record<string, string> {
  const labels: Record<string, string> = {
    "twincut.managed": "true",
    "twincut.cluster": ownership.cluster,
    "twincut.run": ownership.runId,
    "twincut.op": ownership.operationLabel,
  };
  if (ownership.trialId) labels["twincut.trial"] = ownership.trialId;
  if (ownership.actor) labels["twincut.actor"] = ownership.actor;
  return labels;
}

function combineSignals(deadlineMs: number | undefined, external?: AbortSignal): AbortSignal {
  const signals: AbortSignal[] = [];
  if (deadlineMs && deadlineMs > 0) {
    signals.push(AbortSignal.timeout(deadlineMs));
  }
  if (external) {
    signals.push(external);
  }
  if (signals.length === 0) {
    return AbortSignal.timeout(120_000);
  }
  return signals.length === 1 ? signals[0]! : AbortSignal.any(signals);
}

function toMachineRecord(machine: Machine): MachineRecord {
  const netDevs = machine.devices.filter((d) => d.kind === "net");
  const primaryNet = netDevs[0];
  if (!primaryNet || primaryNet.kind !== "net") {
    throw new ProviderError(
      "MALFORMED_DEVICE_LAYOUT",
      `Machine ${machine.id} missing primary net device`,
      { observedExternalId: machine.id },
    );
  }
  const egressDenied =
    primaryNet.egress === false ||
    (Array.isArray(primaryNet.egress) && primaryNet.egress.length === 0);
  const disks: DiskDeviceSpec[] = machine.devices
    .filter((d) => d.kind === "block")
    .map((d) => ({
      name: d.name,
      diskId: d.disk,
      kind: d.boot ? "boot" : "block",
      ...(d.mountAt ? { mountAt: d.mountAt } : {}),
    }));

  return {
    id: machine.id,
    name: machine.name ?? machine.id,
    phase: machine.phase,
    networkId: primaryNet.network,
    privateIp: primaryNet.ip,
    egressDenied,
    hasPublicRoute: false,
    cpus: machine.cpus,
    memoryBytes: machine.memory,
    disks,
    labels: { ...machine.labels },
    providerKind: "virtax-real",
  };
}

function toPointRecord(point: Point, readinessMs: number): PointRecord {
  const netDev = point.shape.devices.find((d) => d.kind === "net");
  const blockDevs = point.shape.devices.filter((d) => d.kind === "block");
  if (blockDevs.length === 0) {
    throw new ProviderError("MALFORMED_DEVICE_LAYOUT", `Point ${point.id} has no block devices`);
  }
  const disks: DiskDeviceSpec[] = blockDevs.map((b) => {
    const diskId = point.disks[b.name];
    if (!diskId) {
      throw new ProviderError(
        "MALFORMED_DEVICE_LAYOUT",
        `Point ${point.id} missing disk entry for ${b.name}`,
      );
    }
    return {
      name: b.name,
      diskId,
      kind: b.name === "boot" ? "boot" : "block",
      ...(b.kind === "block" && b.mountAt ? { mountAt: b.mountAt } : {}),
    };
  });
  return {
    id: point.id,
    ofMachineId: point.of,
    ready: point.ready,
    cpus: point.shape.cpus,
    memoryBytes: point.shape.memory,
    disks,
    networkName: netDev?.name ?? "eth0",
    labels: { ...point.labels },
    readinessMs,
    providerKind: "virtax-real",
  };
}

/** Normalizes http://<host>[:port] URLs for virtax SDK connect(), which passes bare hosts to dns.lookup. */
export function normalizeVirtaxSdkEndpoint(raw: string): string {
  if (raw.startsWith("http://")) {
    return new URL(raw).hostname;
  }
  return raw;
}

export class RealVirtaxProvider implements VirtaxProvider {
  readonly kind = "virtax-real" as const;
  readonly sdkVersion = sdkVersion;
  private readonly endpoint: string;
  private readonly sdkEndpoint: string;
  private readonly apiKey: string;
  private readonly clusterName: string;
  private clientPromise: Promise<Client> | null = null;

  constructor(config: { endpoint: string; apiKey: string; clusterName?: string }) {
    if (!config.endpoint || !config.apiKey) {
      throw new ProviderError("CONFIG_ERROR", "VIRTAX_API and VIRTAX_API_KEY are required");
    }
    this.endpoint = config.endpoint;
    this.sdkEndpoint = normalizeVirtaxSdkEndpoint(config.endpoint);
    this.apiKey = config.apiKey;
    this.clusterName = config.clusterName ?? new URL(config.endpoint).hostname;
  }

  private async getClient(): Promise<Client> {
    if (!this.clientPromise) {
      this.clientPromise = connect({
        endpoint: this.sdkEndpoint,
        apiKey: this.apiKey,
      }).catch((err) => {
        this.clientPromise = null;
        throw mapVirtaxSdkError(err, "connect");
      });
    }
    return this.clientPromise;
  }

  async createNetwork(
    input: { name: string; range?: string },
    options: OperationOptions,
  ): Promise<NetworkRecord> {
    const client = await this.getClient();
    try {
      const net = await client.network.create({
        name: input.name,
        ...(input.range ? { range: input.range } : {}),
        labels: ownershipLabels(options.ownership),
      });
      return {
        id: net.id,
        name: net.name ?? net.id,
        ...(net.range ? { range: net.range } : {}),
        egressDenied: true,
        providerKind: this.kind,
      };
    } catch (err) {
      throw mapVirtaxSdkError(err, options.ownership.operationLabel);
    }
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
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    const labels = ownershipLabels(options.ownership);
    try {
      const image = await client.image.oci(input.imageRef, { signal });
      const netId = id.network(input.networkId);
      const devices: Device[] = [
        client.machine.device.net({
          name: "eth0",
          network: netId,
          egress: false,
        }),
      ];
      if (input.dataDiskSizeBytes && input.dataDiskSizeBytes > 0) {
        const dataDisk = await client.disk.create(
          {
            name: `${input.name}-data`,
            size: input.dataDiskSizeBytes,
            labels,
          },
          { wait: true, signal },
        );
        devices.push(
          client.machine.device.block({
            name: "data",
            disk: dataDisk.id,
            mountAt: "/var/lib/twincut",
          }),
        );
      }
      const arrival = await client.machine.create(
        {
          name: input.name,
          from: image,
          devices,
          labels,
          ...(input.env ? { env: input.env } : {}),
        },
        { wait: true, signal },
      );
      if (!("arrived" in arrival)) {
        const why = "why" in arrival ? arrival.why : "overtaken";
        throw new ProviderError("CONFLICT", `Machine creation did not arrive: ${why}`, {
          operationLabel: options.ownership.operationLabel,
        });
      }
      const rec = toMachineRecord(arrival.arrived);
      if (!rec.egressDenied) {
        throw new ProviderError(
          "ISOLATION_VIOLATION",
          `Machine ${rec.id} did not enforce deny-all internet egress`,
          { observedExternalId: rec.id },
        );
      }
      return rec;
    } catch (err) {
      throw mapVirtaxSdkError(err, options.ownership.operationLabel);
    }
  }

  async capture(
    input: { machineId: string; pointName: string },
    options: OperationOptions,
  ): Promise<PointRecord> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    const t0 = performance.now();
    try {
      const m = await client.machine.get(id.machine(input.machineId));
      const point: Point = await client.machine.capture(
        m,
        { name: input.pointName, labels: ownershipLabels(options.ownership) },
        { wait: true, signal },
      );
      if (point.failed) {
        throw new ProviderError("CONFLICT", `Point capture failed: ${point.failed}`, {
          operationLabel: options.ownership.operationLabel,
          observedExternalId: point.id,
        });
      }
      return toPointRecord(point, Number((performance.now() - t0).toFixed(2)));
    } catch (err) {
      throw mapVirtaxSdkError(err, options.ownership.operationLabel);
    }
  }

  async inspectPoint(
    input: { pointId: string },
    options: OperationOptions,
  ): Promise<PointRecord> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    return withJitteredRetry(
      async () => {
        const point = await client.point.get(id.point(input.pointId));
        return toPointRecord(point, 0);
      },
      { signal },
    );
  }

  async cloneDisk(
    input: { diskId: string; name: string },
    options: OperationOptions,
  ): Promise<DiskDeviceSpec> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    try {
      const copied = await client.disk.copy(
        id.disk(input.diskId),
        { name: input.name, labels: ownershipLabels(options.ownership) },
        { wait: true, signal },
      );
      return { name: input.name, diskId: copied.id, kind: "block" };
    } catch (err) {
      throw mapVirtaxSdkError(err, options.ownership.operationLabel);
    }
  }

  async restore(
    input: {
      name: string;
      point: PointRecord;
      networkId: string;
      netName?: string;
    },
    options: OperationOptions,
  ): Promise<MachineRecord> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    const labels = ownershipLabels(options.ownership);

    const bootSpec = input.point.disks.find((d) => d.kind === "boot" || d.name === "boot");
    if (!bootSpec) {
      throw new ProviderError(
        "MALFORMED_DEVICE_LAYOUT",
        `Point ${input.point.id} missing boot disk`,
        { operationLabel: options.ownership.operationLabel },
      );
    }

    try {
      const rawPoint = await client.point.get(id.point(input.point.id));
      if (rawPoint.kind !== "oci") {
        throw new ProviderError(
          "MALFORMED_DEVICE_LAYOUT",
          `Unsupported point kind: ${rawPoint.kind}`,
          { operationLabel: options.ownership.operationLabel },
        );
      }
      const resumedFrom = await client.image.point(rawPoint as OciPoint, { signal });
      const devices: Device[] = [
        client.machine.device.net({
          name: input.netName ?? input.point.networkName ?? "eth0",
          network: id.network(input.networkId),
          egress: false,
        }),
      ];
      for (const disk of input.point.disks) {
        if (disk.name === "boot" || disk.kind === "boot") continue;
        const copied = await client.disk.copy(
          id.disk(disk.diskId),
          { name: `${input.name}-${disk.name}`, labels },
          { wait: true, signal },
        );
        devices.push(
          client.machine.device.block({
            name: disk.name,
            disk: copied.id,
            ...(disk.mountAt ? { mountAt: disk.mountAt } : {}),
          }),
        );
      }
      // Never override point CPU or memory when resuming from a point (06_provider.md rule 3)
      const arrival = await client.machine.create(
        {
          name: input.name,
          from: resumedFrom,
          devices,
          labels,
        },
        { wait: true, signal },
      );
      if (!("arrived" in arrival)) {
        const why = "why" in arrival ? arrival.why : "overtaken";
        throw new ProviderError("CONFLICT", `Restored sibling did not arrive: ${why}`, {
          operationLabel: options.ownership.operationLabel,
        });
      }
      const rec = toMachineRecord(arrival.arrived);
      if (!rec.egressDenied) {
        throw new ProviderError(
          "ISOLATION_VIOLATION",
          `Restored machine ${rec.id} failed deny-all egress verification`,
          { observedExternalId: rec.id },
        );
      }
      return rec;
    } catch (err) {
      throw mapVirtaxSdkError(err, options.ownership.operationLabel);
    }
  }

  async inspectMachine(
    input: { machineId: string },
    options: OperationOptions,
  ): Promise<MachineRecord> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    return withJitteredRetry(
      async () => {
        const m = await client.machine.get(id.machine(input.machineId));
        return toMachineRecord(m);
      },
      { signal },
    );
  }

  async execControl(
    input: { machineId: string; actor: "sender" | "receiver"; request: Record<string, unknown> },
    options: OperationOptions,
  ): Promise<GuestResponse> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    const timeoutSec = Math.max(5, Math.ceil((options.deadlineMs ?? 30_000) / 1000));
    try {
      const m = await client.machine.get(id.machine(input.machineId));
      if (m.kind !== "oci") {
        throw new ProviderError("MALFORMED_DEVICE_LAYOUT", "execControl requires an OCI machine");
      }
      const res = await client.machine.exec(
        m,
        ["python3", "-m", "guests.booking.control", "--actor", input.actor],
        {
          input: JSON.stringify(input.request),
          timeout: timeoutSec,
          signal,
        },
      );
      const stdout = new TextDecoder().decode(res.output).trim();
      if (res.code !== 0 && !stdout) {
        const stderr = new TextDecoder().decode(res.errors).trim();
        throw new ProviderError("GUEST_EXEC_FAILED", `execControl exited ${res.code}: ${stderr}`);
      }
      const parsed = GuestResponseSchema.safeParse(JSON.parse(stdout));
      if (!parsed.success) {
        throw new ProviderError(
          "GUEST_EXEC_FAILED",
          `Invalid guest response envelope: ${parsed.error.message}`,
        );
      }
      return parsed.data;
    } catch (err) {
      throw mapVirtaxSdkError(err, options.ownership.operationLabel, input.machineId);
    }
  }

  async listOwned(
    filter: { runId?: string; trialId?: string },
    options?: Partial<OperationOptions>,
  ): Promise<OwnedInventorySnapshot> {
    const client = await this.getClient();
    const labels: Record<string, string> = {
      "twincut.managed": "true",
      ...(filter.runId ? { "twincut.run": filter.runId } : {}),
      ...(filter.trialId ? { "twincut.trial": filter.trialId } : {}),
    };
    const signal = combineSignals(options?.deadlineMs, options?.signal);
    return withJitteredRetry(
      async () => {
        const [machines, disks, points, networks] = await Promise.all([
          client.machine.list({ labels }),
          client.disk.list({ labels }),
          client.point.list({ labels }),
          client.network.list({ labels }),
        ]);
        return {
          capturedAtUtc: new Date().toISOString(),
          cluster: this.clusterName,
          providerKind: this.kind,
          machines: machines.map((m) => ({
            id: m.id,
            name: m.name ?? m.id,
            phase: m.phase,
            labels: { ...m.labels },
          })),
          disks: disks.map((d) => ({
            id: d.id,
            name: d.name ?? d.id,
            frozen: d.frozen,
            labels: { ...d.labels },
          })),
          points: points.map((p) => ({
            id: p.id,
            name: p.name ?? p.id,
            ready: p.ready,
            labels: { ...p.labels },
          })),
          networks: networks.map((n) => ({
            id: n.id,
            name: n.name ?? n.id,
            labels: { ...n.labels },
          })),
        };
      },
      { signal },
    );
  }

  async stop(
    input: { machineId: string; force?: boolean; graceSeconds?: number },
    options: OperationOptions,
  ): Promise<void> {
    const client = await this.getClient();
    const signal = combineSignals(options.deadlineMs, options.signal);
    try {
      await client.machine.stop(id.machine(input.machineId), {
        force: input.force ?? false,
        grace: input.graceSeconds ?? 5,
        wait: true,
        signal,
      });
    } catch (err) {
      const mapped = mapVirtaxSdkError(err, options.ownership.operationLabel, input.machineId);
      if (mapped.code === "MISSING") return;
      throw mapped;
    }
  }

  async remove(
    input: { machineId: string; removeDisks?: "none" | "boot" | "all" },
    options: OperationOptions,
  ): Promise<{ removedMachineId: string; removedDiskIds: string[]; remainingDiskIds: string[] }> {
    const client = await this.getClient();
    const mId = id.machine(input.machineId);
    try {
      const mode = input.removeDisks ?? "all";
      if (mode === "none") {
        const res = await client.machine.remove(mId);
        return { removedMachineId: res.removed, removedDiskIds: [], remainingDiskIds: res.left };
      }
      const res = await client.machine.remove(mId, { disks: mode });
      return {
        removedMachineId: res.removed,
        removedDiskIds: res.disks,
        remainingDiskIds: res.left,
      };
    } catch (err) {
      const mapped = mapVirtaxSdkError(err, options.ownership.operationLabel, input.machineId);
      if (mapped.code === "MISSING") {
        return { removedMachineId: input.machineId, removedDiskIds: [], remainingDiskIds: [] };
      }
      throw mapped;
    }
  }

  async removeDisk(input: { diskId: string }, options: OperationOptions): Promise<void> {
    const client = await this.getClient();
    try {
      await client.disk.remove(id.disk(input.diskId));
    } catch (err) {
      const mapped = mapVirtaxSdkError(err, options.ownership.operationLabel, input.diskId);
      if (mapped.code === "MISSING") return;
      throw mapped;
    }
  }

  async removePoint(input: { pointId: string }, options: OperationOptions): Promise<void> {
    const client = await this.getClient();
    try {
      await client.point.remove(id.point(input.pointId));
    } catch (err) {
      const mapped = mapVirtaxSdkError(err, options.ownership.operationLabel, input.pointId);
      if (mapped.code === "MISSING") return;
      throw mapped;
    }
  }

  async removeNetwork(input: { networkId: string }, options: OperationOptions): Promise<void> {
    const client = await this.getClient();
    const netId = id.network(input.networkId);
    try {
      const members = await client.network.members(netId);
      if (members.length > 0) {
        throw new ProviderError(
          "CONFLICT",
          `Network ${input.networkId} still has ${members.length} members`,
          { observedExternalId: input.networkId },
        );
      }
      await client.network.remove(netId);
    } catch (err) {
      const mapped = mapVirtaxSdkError(err, options.ownership.operationLabel, input.networkId);
      if (mapped.code === "MISSING") return;
      throw mapped;
    }
  }

  async close(): Promise<void> {
    if (this.clientPromise) {
      const c = await this.clientPromise;
      await c.close();
      this.clientPromise = null;
    }
  }
}
