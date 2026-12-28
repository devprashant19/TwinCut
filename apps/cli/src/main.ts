import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {
  CliExitCode,
  CreateRunRequestSchema,
  parseRuntimeConfig,
  type PairSymbol,
  type PolicyName,
} from "@twincut/contracts";
import { ALL_PAIRS, ALL_POLICIES } from "@twincut/domain";
import {
  CleanupCoordinator,
  createLocalProviderWithHarness,
  exportSuiteCsv,
  newRunId,
  runTwinCutSuite,
} from "@twincut/runner";
import { MetricsRegistry, StructuredLogger } from "@twincut/telemetry";
import { createVirtaxProvider } from "@twincut/virtax";

function argVal(args: string[], flag: string): string | undefined {
  const idx = args.indexOf(flag);
  return idx >= 0 ? args[idx + 1] : undefined;
}

function printUsage(): void {
  console.log(
    "TwinCut CLI v1 — commands: validate-run <file.json>, smoke, matrix, inventory, reconcile, ingest, verify-data, benchmark, replay",
  );
}

async function main(): Promise<number> {
  const [command, ...rest] = process.argv.slice(2);
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return CliExitCode.OK;
  }

  if (command === "ingest") {
    execFileSync("python", ["scripts/ingest-retail.py"], { stdio: "inherit" });
    return CliExitCode.OK;
  }
  if (command === "verify-data") {
    execFileSync("python", ["scripts/ingest-retail.py", "--verify-only"], { stdio: "inherit" });
    return CliExitCode.OK;
  }

  const mode = argVal(rest, "--mode") ?? process.env.TWINCUT_MODE ?? "local";
  const logger = new StructuredLogger("cli");
  const metrics = new MetricsRegistry();

  let cfg;
  try {
    cfg = parseRuntimeConfig({ ...process.env, TWINCUT_MODE: mode }, "cli");
  } catch (err) {
    logger.error("invalid_runtime_config", {
      errorCode: "CONFIG_ERROR",
      detail: err instanceof Error ? err.message : String(err),
    });
    return CliExitCode.CONFIG_ERROR;
  }

  if (command === "validate-run") {
    const filePath = rest[0];
    if (!filePath || !fs.existsSync(filePath)) {
      logger.error("missing_fixture_file", { errorCode: "CONFIG_ERROR" });
      return CliExitCode.CONFIG_ERROR;
    }
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const parsed = CreateRunRequestSchema.safeParse(raw);
    if (!parsed.success) {
      logger.error("invalid_run_fixture", {
        errorCode: "SCHEMA_VALIDATION_FAILED",
        issues: parsed.error.issues,
      });
      return CliExitCode.CONFIG_ERROR;
    }
    logger.info("valid_run_fixture", { scenario: parsed.data.scenario });
    return CliExitCode.OK;
  }

  const localSetup = cfg.TWINCUT_MODE === "local" ? createLocalProviderWithHarness() : null;
  const provider = localSetup ? localSetup.provider : createVirtaxProvider(cfg);
  const harness = localSetup?.harness;
  const cluster = cfg.TWINCUT_MODE === "local" ? "local-python-sqlite" : "live-virtax";

  try {
    if (command === "inventory") {
      const runId = argVal(rest, "--run-id");
      const snap = await provider.listOwned(runId ? { runId } : {});
      console.log(JSON.stringify(snap, null, 2));
      return CliExitCode.OK;
    }

    if (command === "reconcile") {
      const runId = argVal(rest, "--run-id");
      if (!runId) {
        logger.error("missing_run_id", { errorCode: "CONFIG_ERROR" });
        return CliExitCode.CONFIG_ERROR;
      }
      const apply = rest.includes("--apply");
      const cleanup = new CleanupCoordinator(provider, null, cluster, logger, metrics, harness);
      const baseline = await cleanup.captureBaseline();
      const report = await cleanup.reconcileRun(baseline, runId, { dryRun: !apply, apply });
      console.log(JSON.stringify(report, null, 2));
      return report.inventoryDiff.clean || !apply ? CliExitCode.OK : CliExitCode.UNRESOLVED_CLEANUP;
    }

    if (command === "smoke" || command === "matrix" || command === "replay" || command === "benchmark") {
      const runId = newRunId();
      let pairs: readonly PairSymbol[] = ALL_PAIRS;
      let policies: readonly PolicyName[] = ALL_POLICIES;
      let explicitCells: ReadonlyArray<{ pair: PairSymbol; policy: PolicyName }> | undefined;

      if (command === "smoke") {
        // Exact 4 canonical smoke trials per OPERATIONS.md
        pairs = ["P2", "A0", "A1"];
        policies = ["stable", "guard"];
        explicitCells = [
          { pair: "P2", policy: "stable" },
          { pair: "P2", policy: "guard" },
          { pair: "A0", policy: "guard" },
          { pair: "A1", policy: "stable" },
        ];
      } else if (command === "replay") {
        const pairArg = argVal(rest, "--pair") as PairSymbol | undefined;
        const polArg = argVal(rest, "--policy") as PolicyName | undefined;
        pairs = pairArg ? [pairArg] : ["P2"];
        policies = polArg ? [polArg] : ["stable", "guard"];
      } else if (command === "benchmark") {
        pairs = ["P2"];
        policies = ["stable", "guard"];
      }

      const seedStr = argVal(rest, "--seed");
      const shuffleSeed = seedStr ? Number(seedStr) : undefined;

      const result = await runTwinCutSuite(
        { provider, journal: null, logger, metrics, harness },
        {
          runId,
          mode: cfg.TWINCUT_MODE,
          scenario: "booking-v1",
          fixtureDigest: "booking-v1-control",
          fixtureImage: cfg.FIXTURE_IMAGE,
          cluster,
          pairs,
          policies,
          explicitCells,
          shuffleSeed,
        },
      );

      const outFormat = argVal(rest, "--format") ?? "json";
      if (outFormat === "csv") {
        process.stdout.write(exportSuiteCsv(result));
      } else {
        console.log(
          JSON.stringify(
            {
              runId: result.runId,
              mode: result.mode,
              providerKind: result.providerKind,
              summary: result.summary,
              cleanupClean: result.cleanupClean,
              offlineOk: result.offlineVerification.ok,
              trials: result.trials.map((t) => ({
                pair: t.pair,
                policy: t.policy,
                expected: t.evaluation.expected,
                observed: t.classification.observed,
                matched: t.evaluation.matched,
                unsafe: t.classification.unsafe,
                cleanupClean: t.cleanupClean,
              })),
            },
            null,
            2,
          ),
        );
      }

      const outFile = argVal(rest, "--out");
      if (outFile) {
        fs.mkdirSync(path.dirname(outFile), { recursive: true });
        fs.writeFileSync(outFile, JSON.stringify(result, null, 2), "utf8");
      }

      if (!result.cleanupClean) return CliExitCode.UNRESOLVED_CLEANUP;
      if (!result.offlineVerification.ok) return CliExitCode.INFRA_OR_EVIDENCE_ERROR;
      if (result.summary.matched !== result.summary.total) return CliExitCode.UNEXPECTED_OUTCOME;
      return CliExitCode.OK;
    }

    printUsage();
    return CliExitCode.CONFIG_ERROR;
  } finally {
    await harness?.close();
    await provider.close();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(CliExitCode.INFRA_OR_EVIDENCE_ERROR);
  },
);
