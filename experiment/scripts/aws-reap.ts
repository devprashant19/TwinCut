import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

export interface AwsEc2InstanceRecord {
  instanceId: string;
  region: string;
  state: string;
  instanceType: string;
  publicIp?: string;
  privateIp?: string;
  tags: Record<string, string>;
}

export interface AwsReapPlan {
  checkedAtUtc: string;
  totalInstances: number;
  ownedEphemeralCount: number;
  protectedCount: number;
  anomalies: Array<{ instanceId: string; reason: string }>;
  terminateInstances: AwsEc2InstanceRecord[];
}

/**
 * Compute an external, reboot-proof AWS EC2 termination plan.
 * Strictly targets non-terminated instances tagged `App=twincut` + `Role=ephemeral-virtax-worker`
 * whose ISO-8601 UTC `ExpiresAt` tag is <= nowUtc (or forceUnexpired=true).
 */
export function planAwsReap(
  instances: readonly AwsEc2InstanceRecord[],
  options: { nowUtc?: Date; forceUnexpired?: boolean } = {},
): AwsReapPlan {
  const now = options.nowUtc ?? new Date();
  const forceUnexpired = options.forceUnexpired ?? false;
  const anomalies: AwsReapPlan["anomalies"] = [];
  const terminateInstances: AwsEc2InstanceRecord[] = [];
  let ownedEphemeralCount = 0;
  let protectedCount = 0;

  for (const inst of instances) {
    if (inst.state === "terminated" || inst.state === "shutting-down") {
      continue;
    }
    const tags = inst.tags ?? {};
    if (tags.App !== "twincut" || tags.Role !== "ephemeral-virtax-worker") {
      protectedCount++;
      continue;
    }
    ownedEphemeralCount++;

    const expiresRaw = tags.ExpiresAt;
    if (!expiresRaw) {
      anomalies.push({ instanceId: inst.instanceId, reason: "missing_ExpiresAt_tag" });
      continue;
    }
    const expiresMs = Date.parse(expiresRaw);
    if (!Number.isFinite(expiresMs)) {
      anomalies.push({ instanceId: inst.instanceId, reason: `invalid_ExpiresAt:${expiresRaw}` });
      continue;
    }

    if (forceUnexpired || expiresMs <= now.getTime()) {
      terminateInstances.push(inst);
    }
  }

  return {
    checkedAtUtc: now.toISOString(),
    totalInstances: instances.length,
    ownedEphemeralCount,
    protectedCount,
    anomalies,
    terminateInstances,
  };
}

function queryAwsInstances(region: string): AwsEc2InstanceRecord[] {
  const raw = execFileSync(
    "aws",
    [
      "ec2",
      "describe-instances",
      "--region",
      region,
      "--filters",
      "Name=instance-state-name,Values=pending,running,stopping,stopped",
      "--output",
      "json",
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
  );
  const parsed = JSON.parse(raw) as {
    Reservations?: Array<{
      Instances?: Array<{
        InstanceId?: string;
        InstanceType?: string;
        State?: { Name?: string };
        PublicIpAddress?: string;
        PrivateIpAddress?: string;
        Tags?: Array<{ Key?: string; Value?: string }>;
      }>;
    }>;
  };
  const out: AwsEc2InstanceRecord[] = [];
  for (const res of parsed.Reservations ?? []) {
    for (const inst of res.Instances ?? []) {
      const tags: Record<string, string> = {};
      for (const t of inst.Tags ?? []) {
        if (t.Key) tags[t.Key] = t.Value ?? "";
      }
      out.push({
        instanceId: inst.InstanceId ?? "unknown",
        region,
        state: inst.State?.Name ?? "unknown",
        instanceType: inst.InstanceType ?? "unknown",
        ...(inst.PublicIpAddress ? { publicIp: inst.PublicIpAddress } : {}),
        ...(inst.PrivateIpAddress ? { privateIp: inst.PrivateIpAddress } : {}),
        tags,
      });
    }
  }
  return out;
}

function main(): number {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const forceUnexpired = argv.includes("--force-unexpired");
  const regIdx = argv.indexOf("--region");
  const region = regIdx >= 0 && argv[regIdx + 1] ? argv[regIdx + 1]! : process.env.AWS_REGION ?? "us-east-1";
  const inputIdx = argv.indexOf("--input");

  const instances =
    inputIdx >= 0 && argv[inputIdx + 1]
      ? ((JSON.parse(fs.readFileSync(argv[inputIdx + 1]!, "utf8")) as { instances?: AwsEc2InstanceRecord[] })
          .instances ?? [])
      : queryAwsInstances(region);

  const plan = planAwsReap(instances, { forceUnexpired });
  const result: Record<string, unknown> = {
    mode: apply ? "apply" : "dry-run",
    region,
    ...plan,
  };

  if (apply && plan.terminateInstances.length > 0) {
    const ids = plan.terminateInstances.map((i) => i.instanceId);
    const termRaw = execFileSync(
      "aws",
      ["ec2", "terminate-instances", "--region", region, "--instance-ids", ...ids, "--output", "json"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
    );
    result.termination = JSON.parse(termRaw) as unknown;
  }

  console.log(JSON.stringify(result, null, 2));
  return plan.anomalies.length > 0 ? 2 : 0;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  process.exit(main());
}
