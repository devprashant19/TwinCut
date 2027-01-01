import { describe, expect, it } from "vitest";
import { planNebiusReap, type CloudResourceRecord } from "../../scripts/nebius-reap.js";

describe("External Nebius resource reaper (survives worker reboots)", () => {
  const sampleInventory: CloudResourceRecord[] = [
    {
      kind: "disk",
      id: "computedisk-ephemeral-expired",
      name: "twincut-virtax-worker-boot",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {
        app: "twincut",
        role: "ephemeral-virtax-worker",
        expires_at: "2026-12-29T08:00:00Z",
      },
    },
    {
      kind: "instance",
      id: "computeinstance-ephemeral-expired",
      name: "twincut-virtax-worker",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {
        app: "twincut",
        role: "ephemeral-virtax-worker",
        expires_at: "2026-12-29T08:00:00Z",
      },
    },
    {
      kind: "instance",
      id: "computeinstance-ephemeral-active",
      name: "twincut-virtax-worker-fresh",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {
        app: "twincut",
        role: "ephemeral-virtax-worker",
        expires_at: "2026-12-29T12:00:00Z",
      },
    },
    {
      kind: "instance",
      id: "computeinstance-mgmt-durable",
      name: "twincut-management",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {
        app: "twincut",
        role: "management",
        expires_at: "2026-12-29T01:00:00Z",
      },
    },
    {
      kind: "disk",
      id: "computedisk-mgmt-durable",
      name: "twincut-mgmt-boot",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {
        app: "twincut",
        role: "durable-management",
        expires_at: "2026-12-29T01:00:00Z",
      },
    },
    {
      kind: "instance",
      id: "computeinstance-foreign",
      name: "unrelated-prod-vm",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {},
    },
    {
      kind: "instance",
      id: "computeinstance-bad-expiry",
      name: "twincut-broken-label",
      projectId: "proj-1",
      region: "eu-north1",
      labels: {
        app: "twincut",
        role: "ephemeral-virtax-worker",
        expires_at: "not-a-timestamp",
      },
    },
  ];

  it("plans deletion of expired ephemeral instances before ephemeral disks regardless of guest reboots", () => {
    const plan = planNebiusReap(sampleInventory, {
      nowUtc: new Date("2026-12-29T09:00:00Z"),
    });

    expect(plan.deleteInstances.map((r) => r.id)).toEqual(["computeinstance-ephemeral-expired"]);
    expect(plan.deleteDisks.map((r) => r.id)).toEqual(["computedisk-ephemeral-expired"]);
    expect(plan.protectedCount).toBe(3); // management, durable-management, foreign
    expect(plan.ownedEphemeralCount).toBe(4);
    expect(plan.anomalies).toEqual([
      {
        id: "computeinstance-bad-expiry",
        kind: "instance",
        reason: "invalid_expires_at:not-a-timestamp",
      },
    ]);
  });

  it("never deletes durable management hosts or foreign VMs even under forceUnexpired", () => {
    const plan = planNebiusReap(sampleInventory, {
      nowUtc: new Date("2026-12-29T07:00:00Z"),
      forceUnexpired: true,
    });

    const targeted = new Set([
      ...plan.deleteInstances.map((r) => r.id),
      ...plan.deleteDisks.map((r) => r.id),
    ]);
    expect(targeted.has("computeinstance-ephemeral-active")).toBe(true);
    expect(targeted.has("computeinstance-mgmt-durable")).toBe(false);
    expect(targeted.has("computedisk-mgmt-durable")).toBe(false);
    expect(targeted.has("computeinstance-foreign")).toBe(false);
  });
});
