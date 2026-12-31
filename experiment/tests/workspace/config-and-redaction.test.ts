import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { CliExitCode, CreateRunRequestSchema, parseRuntimeConfig } from "../../packages/contracts/src/index.js";
import { StructuredLogger, redactObject } from "../../packages/telemetry/src/index.js";

describe("Phase 01 contracts, startup modes, and log redaction", () => {
  it("allows local startup with all cloud variables unset", () => {
    const cfg = parseRuntimeConfig({ TWINCUT_MODE: "local" }, "runner");
    expect(cfg.TWINCUT_MODE).toBe("local");
    expect(cfg.MAX_ACTIVE_PAIRS).toBe(1);
  });

  it("rejects live startup before allocation when cloud/virtax variables are missing", () => {
    expect(() => parseRuntimeConfig({ TWINCUT_MODE: "live" }, "runner")).toThrow();
  });

  it("rejects VIRTAX_API_KEY inside API or web environments in live mode", () => {
    expect(() =>
      parseRuntimeConfig(
        {
          TWINCUT_MODE: "live",
          DATABASE_URL: "postgres://u:p@127.0.0.1:5432/twincut",
          APP_ORIGIN: "https://twincut.example.com",
          OIDC_ISSUER: "https://auth.example.com",
          OIDC_CLIENT_ID: "cid",
          OIDC_CLIENT_SECRET: "supersecret",
          SESSION_SECRET: "a".repeat(32),
          FIXTURE_IMAGE: `ghcr.io/org/guest@sha256:${"a".repeat(64)}`,
          VIRTAX_API: "https://10.0.0.5:7400",
          VIRTAX_API_KEY: "vx_secret_canary_value",
        },
        "api",
      ),
    ).toThrow(/Security boundary violation/);
  });

  it("rejects public plaintext HTTP VIRTAX_API URLs while permitting WireGuard RFC1918 or HTTPS endpoints", () => {
    const base = {
      TWINCUT_MODE: "live",
      DATABASE_URL: "postgres://u:p@127.0.0.1:5432/twincut",
      APP_ORIGIN: "https://twincut.example.com",
      OIDC_ISSUER: "https://auth.example.com",
      OIDC_CLIENT_ID: "cid",
      OIDC_CLIENT_SECRET: "supersecret",
      SESSION_SECRET: "a".repeat(32),
      FIXTURE_IMAGE: `ghcr.io/org/guest@sha256:${"a".repeat(64)}`,
      VIRTAX_API_KEY: "vx_secret_canary_value",
    };

    expect(() =>
      parseRuntimeConfig({ ...base, VIRTAX_API: "http://198.51.100.20:7400" }, "runner"),
    ).toThrow(/VIRTAX_API/);

    const wg = parseRuntimeConfig({ ...base, VIRTAX_API: "http://10.99.0.2:7400" }, "runner");
    expect(wg.TWINCUT_MODE).toBe("live");
  });

  it("redacts authorization, cookies, retry keys, and canary secrets from JSON logs", () => {
    const lines: string[] = [];
    const canary = "canary-secret-token-987654";
    const logger = new StructuredLogger("test", {
      sink: (line) => lines.push(line),
      extraSecrets: [canary],
    });
    logger.info("auth_check", {
      requestId: "req-1",
      trialId: "trial-1",
      authorization: "Bearer secret_abc_12345678",
      cookie: "session=xyz",
      retryKey: "k-volatile-123",
      operatorEmail: "op@example.com",
      rawMessage: `token=${canary}`,
    });
    const parsed = JSON.parse(lines[0] ?? "{}") as Record<string, unknown>;
    const serialized = JSON.stringify(parsed);
    expect(serialized).not.toContain("secret_abc_12345678");
    expect(serialized).not.toContain("session=xyz");
    expect(serialized).not.toContain("k-volatile-123");
    expect(serialized).not.toContain("op@example.com");
    expect(serialized).not.toContain(canary);
    expect(redactObject({ VIRTAX_API_KEY: "secret" }).VIRTAX_API_KEY).toBe("[REDACTED]");
    const sampleDate = new Date("2026-12-30T15:00:00.000Z");
    expect(redactObject({ updated_at: sampleDate })).toEqual({
      updated_at: "2026-12-30T15:00:00.000Z",
    });
  });

  it("rejects duplicate pairs in run request and causes CLI validate-run to exit nonzero", () => {
    const bad = { scenario: "booking-v1", pairs: ["P2", "P2"], policies: ["stable"] };
    expect(CreateRunRequestSchema.safeParse(bad).success).toBe(false);

    const tmpFile = path.join(os.tmpdir(), `twincut-bad-${Date.now()}.json`);
    fs.writeFileSync(tmpFile, JSON.stringify(bad), "utf8");
    let exitCode = 0;
    try {
      execFileSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("../../apps/cli/src/main.ts", import.meta.url)), "validate-run", tmpFile],
        { stdio: "pipe" },
      );
    } catch (err) {
      exitCode = (err as { status?: number }).status ?? 1;
    } finally {
      fs.unlinkSync(tmpFile);
    }
    expect(exitCode).toBe(CliExitCode.CONFIG_ERROR);
  });
});
