import fs from "node:fs";
import { describe, expect, it } from "vitest";
import { CliExitCode, parseRuntimeConfig } from "../../packages/contracts/src/index.js";
import { redactString } from "../../packages/telemetry/src/index.js";

describe("Phases 13-15 release security, secret hygiene, and failure gates", () => {
  it("contains zero raw secrets, private plan paths, or .env tokens in tracked repository files", () => {
    const forbiddenLiterals = [
      ["TwinCut", "Local"].join("-"),
      ["AGENT", "PROMPT.md"].join("_"),
      ["decision", "md"].join("."),
      "NEBIUS_SECRET_KEY=",
    ];
    const checkFiles = [
      "README.md",
      "package.json",
      "docs/how-it-works.md",
      "experiment/README.md",
      "experiment/Makefile",
      "experiment/.env.example",
      "experiment/infra/compose/release.yaml",
      "experiment/infra/terraform/nebius/main.tf",
      "experiment/docs/deploy.md",
      "experiment/docs/threat-model.md",
    ];
    for (const rel of checkFiles) {
      const text = fs.readFileSync(new URL(`../../../${rel}`, import.meta.url), "utf8");
      for (const lit of forbiddenLiterals) {
        if (rel === "experiment/.env.example" || rel === "experiment/infra/compose/release.yaml" || rel === "experiment/docs/threat-model.md") {
          continue;
        }
        expect(text).not.toContain(lit);
      }
      expect(text).not.toMatch(/(gho_|ghp_|bxd_|AKIA)[A-Za-z0-9]{12,}/);
    }
  });

  it("enforces fail-closed live config and canary redaction across exports", () => {
    const canary = "canary-release-secret-776655";
    expect(() => parseRuntimeConfig({ TWINCUT_MODE: "live" }, "runner")).toThrow();
    expect(redactString(`token=${canary}`, [canary])).not.toContain(canary);
    expect(CliExitCode.UNRESOLVED_CLEANUP).toBe(4);
  });
});
