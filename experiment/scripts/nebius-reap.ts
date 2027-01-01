import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

export type CloudResourceKind = "instance" | "disk" | "snapshot" | "filesystem" | "bucket" | "allocation";

export interface CloudResourceRecord {
  kind: CloudResourceKind;
  id: string;
  name: string;
  projectId: string;
  region?: string | null;
  labels: Record<string, string>;
}

export interface ReapPlan {
  checkedAtUtc: string;
  totalResources: number;
  ownedEphemeralCount: number;
  protectedCount: number;
  anomalies: Array<{ id: string; kind: CloudResourceKind; reason: string }>;
  /** Ordered strictly instances -> disks so boot disks never fail deletion due to attached VMs. */
  deleteInstances: CloudResourceRecord[];
  deleteDisks: CloudResourceRecord[];
}

const EPHEMERAL_ROLES = new Set(["ephemeral-virtax-worker"]);
const DURABLE_ROLES = new Set(["management", "durable-management"]);

/**
 * Compute an external, reboot-independent cleanup plan from live Nebius API inventory.
 * Only resources explicitly labelled `app=twincut` AND `role=ephemeral-virtax-worker`
 * whose `expires_at` ISO-8601 UTC timestamp is <= nowUtc (or if forceUnexpired=true) are targeted.
 */
export function planNebiusReap(
  resources: readonly CloudResourceRecord[],
  options: { nowUtc?: Date; forceUnexpired?: boolean } = {},
): ReapPlan {
  const now = options.nowUtc ?? new Date();
  const forceUnexpired = options.forceUnexpired ?? false;
  const anomalies: ReapPlan["anomalies"] = [];
  const deleteInstances: CloudResourceRecord[] = [];
  const deleteDisks: CloudResourceRecord[] = [];

  let ownedEphemeralCount = 0;
  let protectedCount = 0;

  for (const res of resources) {
    const labels = res.labels ?? {};
    if (labels.app !== "twincut") {
      protectedCount++;
      continue;
    }

    const role = labels.role ?? "";
    if (DURABLE_ROLES.has(role) || !EPHEMERAL_ROLES.has(role)) {
      protectedCount++;
      continue;
    }

    ownedEphemeralCount++;

    if (res.kind !== "instance" && res.kind !== "disk") {
      anomalies.push({ id: res.id, kind: res.kind, reason: `unsupported_ephemeral_kind:${res.kind}` });
      continue;
    }

    const expiresRaw = labels.expires_at;
    if (!expiresRaw) {
      anomalies.push({ id: res.id, kind: res.kind, reason: "missing_expires_at_label" });
      continue;
    }
    const expiresMs = Date.parse(expiresRaw);
    if (!Number.isFinite(expiresMs)) {
      anomalies.push({ id: res.id, kind: res.kind, reason: `invalid_expires_at:${expiresRaw}` });
      continue;
    }

    if (forceUnexpired || expiresMs <= now.getTime()) {
      if (res.kind === "instance") {
        deleteInstances.push(res);
      } else {
        deleteDisks.push(res);
      }
    }
  }

  return {
    checkedAtUtc: now.toISOString(),
    totalResources: resources.length,
    ownedEphemeralCount,
    protectedCount,
    anomalies,
    deleteInstances,
    deleteDisks,
  };
}

function runPythonInventory(args: string[]): unknown {
  const scriptPath = fileURLToPath(new URL("nebius_cloud_inventory.py", import.meta.url));
  const out = execFileSync("python", [scriptPath, ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  return JSON.parse(out) as unknown;
}

function main(): number {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply");
  const forceUnexpired = argv.includes("--force-unexpired");
  const inputIdx = argv.indexOf("--input");

  let resources: CloudResourceRecord[] = [];
  let rawInventory: Record<string, unknown> = {};

  if (inputIdx >= 0 && argv[inputIdx + 1]) {
    const parsed = JSON.parse(fs.readFileSync(argv[inputIdx + 1], "utf8")) as {
      resources?: CloudResourceRecord[];
    };
    resources = parsed.resources ?? [];
    rawInventory = parsed as Record<string, unknown>;
  } else {
    const parsed = runPythonInventory([]) as { resources?: CloudResourceRecord[] } & Record<string, unknown>;
    resources = parsed.resources ?? [];
    rawInventory = parsed;
  }

  const plan = planNebiusReap(resources, { forceUnexpired });
  const output: Record<string, unknown> = {
    mode: apply ? "apply" : "dry-run",
    ...plan,
    regionVcpuQuotas: rawInventory.regionVcpuQuotas ?? [],
    projects: rawInventory.projects ?? [],
  };

  if (apply && (plan.deleteInstances.length > 0 || plan.deleteDisks.length > 0)) {
    const pyArgs: string[] = [];
    if (plan.deleteInstances.length > 0) {
      pyArgs.push("--delete-instances", ...plan.deleteInstances.map((i) => i.id));
    }
    if (plan.deleteDisks.length > 0) {
      pyArgs.push("--delete-disks", ...plan.deleteDisks.map((d) => d.id));
    }
    output.execution = runPythonInventory(pyArgs);
  }

  console.log(JSON.stringify(output, null, 2));
  return plan.anomalies.length > 0 ? 2 : 0;
}

const isEntrypoint =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntrypoint) {
  process.exit(main());
}
