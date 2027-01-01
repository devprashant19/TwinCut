import { describe, expect, it } from "vitest";
import { planAwsReap, type AwsEc2InstanceRecord } from "../../scripts/aws-reap.js";

describe("External AWS EC2 Virtax worker reaper", () => {
  const sample: AwsEc2InstanceRecord[] = [
    {
      instanceId: "i-0expired11111111",
      region: "us-east-1",
      state: "running",
      instanceType: "m8i-flex.2xlarge",
      tags: {
        App: "twincut",
        Role: "ephemeral-virtax-worker",
        ExpiresAt: "2026-12-29T08:00:00Z",
      },
    },
    {
      instanceId: "i-0active22222222",
      region: "us-east-1",
      state: "running",
      instanceType: "m8i-flex.2xlarge",
      tags: {
        App: "twincut",
        Role: "ephemeral-virtax-worker",
        ExpiresAt: "2026-12-29T18:00:00Z",
      },
    },
    {
      instanceId: "i-0unrelated33333",
      region: "us-east-1",
      state: "running",
      instanceType: "t3.micro",
      tags: {
        App: "other-project",
        ExpiresAt: "2026-12-29T01:00:00Z",
      },
    },
    {
      instanceId: "i-0badtag44444444",
      region: "us-east-1",
      state: "stopped",
      instanceType: "m8i.2xlarge",
      tags: {
        App: "twincut",
        Role: "ephemeral-virtax-worker",
      },
    },
  ];

  it("terminates only expired TwinCut ephemeral workers and preserves foreign instances", () => {
    const plan = planAwsReap(sample, { nowUtc: new Date("2026-12-29T09:00:00Z") });
    expect(plan.terminateInstances.map((i) => i.instanceId)).toEqual(["i-0expired11111111"]);
    expect(plan.protectedCount).toBe(1);
    expect(plan.ownedEphemeralCount).toBe(3);
    expect(plan.anomalies).toEqual([
      { instanceId: "i-0badtag44444444", reason: "missing_ExpiresAt_tag" },
    ]);
  });
});
