import { z } from "zod";
import { TwinCutModeSchema, type TwinCutMode } from "./schemas.js";

const BooleanFlagSchema = z
  .enum(["true", "false", "1", "0"])
  .transform((v) => v === "true" || v === "1");

const LocalConfigSchema = z.object({
  TWINCUT_MODE: z.literal("local"),
  DATABASE_URL: z.string().min(1).optional(),
  MIGRATION_DATABASE_URL: z.string().min(1).optional(),
  APP_ORIGIN: z.string().url().default("http://localhost:3000"),
  OIDC_ISSUER: z.string().min(1).default("http://127.0.0.1:3001/oidc"),
  OIDC_CLIENT_ID: z.string().min(1).default("twincut-local-client"),
  OIDC_CLIENT_SECRET: z.string().min(1).default("local-dev-oidc-secret"),
  SESSION_SECRET: z
    .string()
    .min(16)
    .default("local-dev-session-secret-change-in-prod"),
  FIXTURE_IMAGE: z.string().min(1).default("twincut-guest:local"),
  MAX_ACTIVE_PAIRS: z.coerce.number().int().min(1).max(1).default(1),
  CAPTURE_TIMEOUT_MS: z.coerce.number().int().min(1000).default(120000),
  TRIAL_TIMEOUT_MS: z.coerce.number().int().min(1000).default(300000),
  ALLOW_NEW_RUNS: BooleanFlagSchema.default("true"),
  REPORT_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
});

function isPrivateOrEncryptedControlUrl(rawUrl: string): boolean {
  const u = new URL(rawUrl);
  if (u.protocol === "https:") return true;
  if (u.protocol !== "http:") return false;
  const host = u.hostname.toLowerCase();
  if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host.endsWith(".internal")) {
    return true;
  }
  const m = /^(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(host);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

const LiveConfigSchema = z.object({
  TWINCUT_MODE: z.literal("live"),
  DATABASE_URL: z.string().url(),
  MIGRATION_DATABASE_URL: z.string().url().optional(),
  APP_ORIGIN: z.string().url(),
  OIDC_ISSUER: z.string().url(),
  OIDC_CLIENT_ID: z.string().min(1),
  OIDC_CLIENT_SECRET: z.string().min(8),
  SESSION_SECRET: z.string().min(32),
  VIRTAX_API: z
    .string()
    .url()
    .refine(isPrivateOrEncryptedControlUrl, {
      message: "VIRTAX_API must use HTTPS or an encrypted private/WireGuard RFC1918 endpoint (never public plaintext HTTP)",
    }),
  VIRTAX_API_KEY: z.string().min(12),
  FIXTURE_IMAGE: z.string().regex(/@sha256:[a-f0-9]{64}$/, {
    message: "FIXTURE_IMAGE must be pinned to an immutable @sha256 digest in live mode",
  }),
  NEBIUS_S3_ENDPOINT: z.string().url().optional(),
  NEBIUS_S3_REGION: z.string().min(1).optional(),
  NEBIUS_S3_BUCKET: z.string().min(1).optional(),
  MAX_ACTIVE_PAIRS: z.coerce.number().int().min(1).max(1).default(1),
  CAPTURE_TIMEOUT_MS: z.coerce.number().int().min(5000).default(120000),
  TRIAL_TIMEOUT_MS: z.coerce.number().int().min(5000).default(300000),
  ALLOW_NEW_RUNS: BooleanFlagSchema.default("false"),
  REPORT_RETENTION_DAYS: z.coerce.number().int().min(1).default(7),
});

export type RuntimeConfig =
  | z.infer<typeof LocalConfigSchema>
  | z.infer<typeof LiveConfigSchema>;

export function parseRuntimeConfig(
  env: Record<string, string | undefined>,
  role: "api" | "runner" | "web" | "cli" = "runner",
): RuntimeConfig {
  const modeResult = TwinCutModeSchema.safeParse(env.TWINCUT_MODE);
  if (!modeResult.success) {
    throw new Error(
      `Invalid or missing TWINCUT_MODE (${String(env.TWINCUT_MODE)}). Must be explicitly "local" or "live".`,
    );
  }
  const mode: TwinCutMode = modeResult.data;
  if (mode === "local") {
    return LocalConfigSchema.parse(env);
  }
  // In live mode, API and web never require VIRTAX_API_KEY (boundary rule from CONTRACTS.md)
  if (role === "api" || role === "web") {
    const nonRunnerLive = LiveConfigSchema.omit({
      VIRTAX_API: true,
      VIRTAX_API_KEY: true,
    });
    const parsed = nonRunnerLive.parse(env);
    if (env.VIRTAX_API_KEY) {
      throw new Error(
        `Security boundary violation: VIRTAX_API_KEY must not be present in ${role} environment`,
      );
    }
    return { ...parsed, VIRTAX_API: "", VIRTAX_API_KEY: "" } as RuntimeConfig;
  }
  return LiveConfigSchema.parse(env);
}
