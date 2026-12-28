import fs from "node:fs";
import {
  CliExitCode,
  CreateRunRequestSchema,
  parseRuntimeConfig,
} from "@twincut/contracts";
import { StructuredLogger } from "@twincut/telemetry";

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

  const modeIdx = rest.indexOf("--mode");
  const mode = modeIdx >= 0 ? rest[modeIdx + 1] : process.env.TWINCUT_MODE ?? "local";
  const logger = new StructuredLogger("cli");

  try {
    parseRuntimeConfig({ ...process.env, TWINCUT_MODE: mode }, "cli");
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

  logger.error("unimplemented_subcommand", {
    errorCode: "NOT_YET_IMPLEMENTED",
    command,
  });
  return CliExitCode.CONFIG_ERROR;
}

main().then(
  (code) => process.exit(code),
  () => process.exit(CliExitCode.CONFIG_ERROR),
);
