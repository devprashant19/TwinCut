import { describe, expect, it } from "vitest";
import { control } from "virtax/testing";
import { parseRuntimeConfig } from "../../packages/contracts/src/index.js";
import {
  createVirtaxProvider,
  diffInventory,
  FakeVirtaxProvider,
  normalizeVirtaxSdkEndpoint,
  ProviderError,
  RealVirtaxProvider,
} from "../../packages/virtax/src/index.js";

describe("Phase 06 Virtax adapter (real gRPC control mock + fault-injecting fake)", () => {
  it("refuses routing a live run to FakeVirtaxProvider", () => {
    const liveCfg = parseRuntimeConfig(
      {
        TWINCUT_MODE: "live",
        DATABASE_URL: "postgres://u:p@127.0.0.1:5432/twincut",
        APP_ORIGIN: "https://twincut.example.com",
        OIDC_ISSUER: "https://auth.example.com",
        OIDC_CLIENT_ID: "cid",
        OIDC_CLIENT_SECRET: "secret-val",
        SESSION_SECRET: "x".repeat(32),
        VIRTAX_API: "https://10.0.0.5:7400",
        VIRTAX_API_KEY: "vx_live_key_123456",
        FIXTURE_IMAGE: `ghcr.io/org/guest@sha256:${"a".repeat(64)}`,
      },
      "runner",
    );
    const fake = new FakeVirtaxProvider();
    expect(() => createVirtaxProvider(liveCfg, { fakeProvider: fake })).toThrow(ProviderError);
    try {
      createVirtaxProvider(liveCfg, { fakeProvider: fake });
    } catch (err) {
      expect((err as ProviderError).code).toBe("SIMULATION_NOT_ALLOWED_IN_LIVE");
    }
  });

  it("exercises RealVirtaxProvider over gRPC against virtax/testing control()", async () => {
    const ctrl = await control();
    const provider = new RealVirtaxProvider({
      endpoint: `http://127.0.0.1:${ctrl.server.port}`,
      apiKey: "vx_test_key_123456",
      clusterName: "test-grpc",
    });

    try {
      const ownership = { cluster: "test-grpc", runId: "run-1", operationLabel: "op-net" };
      const net = await provider.createNetwork({ name: "src-net" }, { ownership });
      expect(net.providerKind).toBe("virtax-real");

      const vm = await provider.bootFixture(
        {
          name: "src-sender",
          imageRef: "docker.io/library/alpine:latest",
          networkId: net.id,
          dataDiskSizeBytes: 64 * 1024 * 1024,
        },
        { ownership: { ...ownership, operationLabel: "op-boot", actor: "sender" } },
      );
      expect(vm.egressDenied).toBe(true);
      expect(vm.hasPublicRoute).toBe(false);
      expect(vm.disks.length).toBe(2);

      const pt = await provider.capture(
        { machineId: vm.id, pointName: "pt-P" },
        { ownership: { ...ownership, operationLabel: "op-cap" } },
      );
      expect(pt.ready).toBe(true);
      expect(pt.disks.length).toBe(2);

      const trialNet = await provider.createNetwork(
        { name: "trial-net" },
        { ownership: { ...ownership, trialId: "tr-1", operationLabel: "op-tnet" } },
      );
      const sibling = await provider.restore(
        { name: "sib-sender", point: pt, networkId: trialNet.id },
        { ownership: { ...ownership, trialId: "tr-1", operationLabel: "op-restore" } },
      );
      expect(sibling.cpus).toBe(pt.cpus);
      expect(sibling.memoryBytes).toBe(pt.memoryBytes);
      expect(sibling.egressDenied).toBe(true);
      expect(sibling.networkId).toBe(trialNet.id);

      const owned = await provider.listOwned({ runId: "run-1" });
      expect(owned.machines.length).toBe(2);
      expect(owned.points.length).toBe(1);

      await provider.stop({ machineId: sibling.id }, { ownership });
      await provider.remove({ machineId: sibling.id, removeDisks: "all" }, { ownership });
      await provider.removeNetwork({ networkId: trialNet.id }, { ownership });
      await provider.stop({ machineId: vm.id }, { ownership });
      await provider.remove({ machineId: vm.id, removeDisks: "all" }, { ownership });
      await provider.removePoint({ pointId: pt.id }, { ownership });
      await provider.removeNetwork({ networkId: net.id }, { ownership });
    } finally {
      await provider.close();
      await ctrl.close();
    }
  });

  it("handles malformed device layouts, timeouts, capacity refusal, partial disk copy, and sentinel preservation", async () => {
    const fake = new FakeVirtaxProvider();
    const sentinel = fake.seedSentinel({ machineName: "unrelated-prod", networkName: "unrelated-net" });
    const ownership = { cluster: "fake-local", runId: "run-fault", operationLabel: "op-1" };
    const baseline = await fake.listOwned({});

    // Malformed point (no boot disk)
    const net = await fake.createNetwork({ name: "n1" }, { ownership });
    await expect(
      fake.restore(
        {
          name: "bad-vm",
          networkId: net.id,
          point: {
            id: "pt-bad",
            ofMachineId: "vm-0",
            ready: true,
            cpus: 1,
            memoryBytes: 512 * 1024 * 1024,
            disks: [{ name: "data", diskId: "d1", kind: "block" }],
            networkName: "eth0",
            labels: {},
            readinessMs: 1,
            providerKind: "virtax-fake",
          },
        },
        { ownership },
      ),
    ).rejects.toMatchObject({ code: "MALFORMED_DEVICE_LAYOUT" });

    // Capacity refusal
    fake.injectFault({ action: "bootFixture", code: "EXHAUSTED", message: "No room on worker" });
    await expect(
      fake.bootFixture({ name: "vm-cap", imageRef: "img:1", networkId: net.id }, { ownership }),
    ).rejects.toMatchObject({ code: "EXHAUSTED" });

    // Timeout after create leaves observable external ID for reconciliation
    fake.injectFault({
      action: "bootFixture",
      code: "OUTCOME_UNKNOWN",
      message: "gRPC deadline exceeded after create",
      createSideEffectBeforeFail: true,
    });
    let leakedId: string | undefined;
    try {
      await fake.bootFixture({ name: "vm-timeout", imageRef: "img:1", networkId: net.id }, { ownership });
    } catch (err) {
      expect((err as ProviderError).code).toBe("OUTCOME_UNKNOWN");
      leakedId = (err as ProviderError).observedExternalId;
    }
    expect(leakedId).toBeTruthy();

    // Partial disk-copy failure cleans up partial clone
    const vm = await fake.inspectMachine({ machineId: leakedId! }, { ownership });
    const pt = await fake.capture({ machineId: vm.id, pointName: "pt-1" }, { ownership });
    fake.injectFault({ action: "cloneDisk", code: "UNAVAILABLE", message: "Storage pool stall" });
    await expect(
      fake.restore({ name: "vm-partial", point: pt, networkId: net.id }, { ownership }),
    ).rejects.toMatchObject({ code: "PARTIAL_DISK_COPY" });

    // Aborted wait
    const ac = new AbortController();
    ac.abort();
    await expect(
      fake.inspectPoint({ pointId: pt.id }, { ownership, signal: ac.signal }),
    ).rejects.toMatchObject({ code: "ABORTED" });

    // Cleanup owned resources and verify sentinel survives
    await fake.stop({ machineId: vm.id }, { ownership });
    await fake.remove({ machineId: vm.id, removeDisks: "all" }, { ownership });
    await fake.removePoint({ pointId: pt.id }, { ownership });
    for (const d of pt.disks) {
      await fake.removeDisk({ diskId: d.diskId }, { ownership });
    }
    await fake.removeNetwork({ networkId: net.id }, { ownership });

    const after = await fake.listOwned({});
    const diff = diffInventory(baseline, after, "run-fault");
    expect(diff.clean).toBe(true);
    expect(after.machines.some((m) => m.id === sentinel.machineId)).toBe(true);
  });

  it("normalizes http://<ip>:7400 endpoints to bare hostnames for virtax SDK dialer", () => {
    expect(normalizeVirtaxSdkEndpoint("http://10.99.0.2:7400")).toBe("10.99.0.2");
    expect(normalizeVirtaxSdkEndpoint("https://api.twincut.example.com")).toBe(
      "https://api.twincut.example.com",
    );
    expect(normalizeVirtaxSdkEndpoint("10.99.0.2")).toBe("10.99.0.2");
  });
});
