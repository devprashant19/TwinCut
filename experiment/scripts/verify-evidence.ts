import fs from "node:fs";
import path from "node:path";
import { CliExitCode, SourceHistoryManifestSchema } from "../packages/contracts/src/index.js";
import { verifyRecordedArtifacts, type RecordedTrialArtifact } from "../packages/domain/src/index.js";

/** Re-derives every verdict in a report saved with `--out`, against the slots planned before it ran. */
function verifyReport(reportPath: string, requireLive: boolean): number {
  if (!fs.existsSync(reportPath)) {
    console.error(JSON.stringify({ ok: false, error: "MISSING_REPORT", reportPath }));
    return CliExitCode.INFRA_OR_EVIDENCE_ERROR;
  }
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8")) as {
    runId?: string;
    plannedSlotIds?: string[];
    trials?: Array<{ artifact?: RecordedTrialArtifact }>;
  };
  const artifacts = (report.trials ?? []).flatMap((t) => (t.artifact ? [t.artifact] : []));
  if (!Array.isArray(report.plannedSlotIds) || report.plannedSlotIds.length === 0) {
    console.error(JSON.stringify({ ok: false, error: "MISSING_PLAN", reportPath }));
    return CliExitCode.INFRA_OR_EVIDENCE_ERROR;
  }
  const result = verifyRecordedArtifacts(report.plannedSlotIds, artifacts, { requireLive });
  console.log(JSON.stringify({ runId: report.runId, ...result }, null, 2));
  return result.ok ? CliExitCode.OK : CliExitCode.INFRA_OR_EVIDENCE_ERROR;
}

function main(): number {
  const args = process.argv.slice(2);
  const auditMode = args.includes("--audit");
  const dirIdx = args.indexOf("--dir");
  const targetDir = dirIdx >= 0 ? args[dirIdx + 1] : undefined;

  if (auditMode) {
    const requiredPaths = [
      "package.json",
      "pnpm-workspace.yaml",
      ".gitignore",
      ".dockerignore",
      "experiment/.env.example",
      "experiment/Makefile",
      "experiment/infra/compose/local.yaml",
      "experiment/packages/contracts/src/index.ts",
      "experiment/packages/telemetry/src/index.ts",
    ];
    const missing = requiredPaths.filter((p) => !fs.existsSync(new URL(`../../${p}`, import.meta.url)));
    if (missing.length > 0) {
      console.error(JSON.stringify({ ok: false, error: "MISSING_PATHS", missing }));
      return CliExitCode.INFRA_OR_EVIDENCE_ERROR;
    }
    console.log(JSON.stringify({ ok: true, checked: requiredPaths.length }));
    return CliExitCode.OK;
  }

  const reportIdx = args.indexOf("--report");
  if (reportIdx >= 0) {
    return verifyReport(path.resolve(args[reportIdx + 1] ?? ""), args.includes("--require-live"));
  }

  if (!targetDir) {
    console.error(JSON.stringify({ ok: false, error: "NOTHING_TO_VERIFY", usage: "--report <file> | --dir <path> | --audit" }));
    return CliExitCode.CONFIG_ERROR;
  }

  const manifestPath = path.resolve(targetDir, "manifest.json");
  if (!fs.existsSync(manifestPath)) {
    console.error(JSON.stringify({ ok: false, error: "MISSING_MANIFEST", manifestPath }));
    return CliExitCode.INFRA_OR_EVIDENCE_ERROR;
  }
  const raw = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as unknown;
  const parsed = SourceHistoryManifestSchema.safeParse(raw);
  if (!parsed.success) {
    console.error(JSON.stringify({ ok: false, error: "INVALID_MANIFEST", issues: parsed.error.issues }));
    return CliExitCode.CONFIG_ERROR;
  }
  console.log(JSON.stringify({ ok: true, historyId: parsed.data.historyId, mode: parsed.data.mode }));
  return CliExitCode.OK;
}

process.exit(main());
