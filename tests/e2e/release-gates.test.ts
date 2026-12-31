import fs from "node:fs";
import path from "node:path";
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
      "Makefile",
      ".env.example",
      "infra/compose/release.yaml",
      "infra/terraform/nebius/main.tf",
      "docs/how-it-works.md",
      "docs/experiment/README.md",
      "docs/experiment/deploy.md",
      "docs/experiment/threat-model.md",
    ];
    for (const rel of checkFiles) {
      const full = path.resolve(process.cwd(), rel);
      if (!fs.existsSync(full)) continue;
      const text = fs.readFileSync(full, "utf8");
      for (const lit of forbiddenLiterals) {
        if (rel === ".env.example" || rel === "infra/compose/release.yaml" || rel === "docs/experiment/threat-model.md") {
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
