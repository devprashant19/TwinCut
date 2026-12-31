import { execSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { parseRuntimeConfig, CliExitCode } from "../packages/contracts/src/index.js";
import { StructuredLogger } from "../packages/telemetry/src/index.js";

interface CheckResult {
  name: string;
  status: "PASS" | "WARN" | "BLOCKED" | "FAIL";
  detail: string;
}

function tryExec(cmd: string): { ok: boolean; out: string } {
  try {
    const out = execSync(cmd, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
    return { ok: true, out };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, out: msg.split("\n")[0] ?? "failed" };
  }
}

function parseEnvFileSafe(envPath: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!fs.existsSync(envPath)) return out;
  for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const s = line.trim();
    if (!s || s.startsWith("#")) continue;
    const eq = s.indexOf("=");
    if (eq <= 0) continue;
    const key = s.slice(0, eq).trim();
    const val = s.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    out[key] = val;
  }
  return out;
}

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return crypto.createHmac("sha256", key).update(data, "utf8").digest();
}

async function probeNebiusS3ReadOnly(
  endpoint: string,
  region: string,
  accessKey: string,
  secretKey: string,
  bucket?: string,
): Promise<CheckResult> {
  const url = new URL(endpoint);
  const host = url.host;
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const canonicalUri = bucket ? `/${bucket}` : "/";
  const canonicalQuery = bucket ? "list-type=2&max-keys=1" : "";
  const payloadHash = crypto.createHash("sha256").update("").digest("hex");
  const canonicalHeaders = `host:${host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = `GET\n${canonicalUri}\n${canonicalQuery}\n${canonicalHeaders}\n${signedHeaders}\n${payloadHash}`;
  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = `AWS4-HMAC-SHA256\n${amzDate}\n${scope}\n${crypto.createHash("sha256").update(canonicalRequest).digest("hex")}`;
  const kDate = hmacSha256(`AWS4${secretKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, "s3");
  const kSigning = hmacSha256(kService, "aws4_request");
  const sig = crypto.createHmac("sha256", kSigning).update(stringToSign).digest("hex");
  const auth = `AWS4-HMAC-SHA256 Credential=${accessKey}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;

  const targetUrl = `${url.origin}${canonicalUri}${canonicalQuery ? `?${canonicalQuery}` : ""}`;
  const resp = await fetch(targetUrl, {
    method: "GET",
    headers: {
      Host: host,
      "x-amz-date": amzDate,
      "x-amz-content-sha256": payloadHash,
      Authorization: auth,
    },
    signal: AbortSignal.timeout(10000),
  });
  if (resp.status === 200) {
    return {
      name: "nebius_object_storage",
      status: "PASS",
      detail: `Authenticated S3 read-only check on ${region} (${bucket ? `bucket=${bucket}` : "ListBuckets"}) returned HTTP 200`,
    };
  }
  if (resp.status === 404) {
    return {
      name: "nebius_object_storage",
      status: "BLOCKED",
      detail: `Bucket absent on ${region} (HTTP 404)`,
    };
  }
  return {
    name: "nebius_object_storage",
    status: "FAIL",
    detail: `Nebius S3 returned HTTP ${resp.status}`,
  };
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  const modeIdx = args.indexOf("--mode");
  const requestedMode = modeIdx >= 0 ? args[modeIdx + 1] : process.env.TWINCUT_MODE ?? "local";
  const stageIdx = args.indexOf("--stage");
  const stage = stageIdx >= 0 ? args[stageIdx + 1] : "all";

  const envFromFile = {
    ...parseEnvFileSafe(fileURLToPath(new URL("../../.env", import.meta.url))),
    ...parseEnvFileSafe(fileURLToPath(new URL("../.env", import.meta.url))),
  };
  const mergedEnv: Record<string, string | undefined> = {
    ...envFromFile,
    ...process.env,
    TWINCUT_MODE: requestedMode,
  };

  const logger = new StructuredLogger("doctor", {
    extraSecrets: [
      mergedEnv.NEBIUS_API_KEY ?? "",
      mergedEnv.NEBIUS_SECRET_KEY ?? "",
      mergedEnv.NEBIUS_IAM_TOKEN ?? "",
      mergedEnv.NEBIUS_PRIVATE_KEY_FILE ?? "",
      mergedEnv.VIRTAX_API_KEY ?? "",
      mergedEnv.OIDC_CLIENT_SECRET ?? "",
      mergedEnv.SESSION_SECRET ?? "",
    ],
  });

  const checks: CheckResult[] = [];
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node_version",
    status: nodeMajor >= 22 ? "PASS" : "FAIL",
    detail: `Node ${process.version} (requires >=22)`,
  });

  const pnpmVer = tryExec("pnpm -v");
  checks.push({
    name: "pnpm",
    status: pnpmVer.ok ? "PASS" : "FAIL",
    detail: pnpmVer.ok ? `pnpm ${pnpmVer.out}` : pnpmVer.out,
  });

  const pyVer = tryExec("python --version");
  checks.push({
    name: "python",
    status: pyVer.ok ? "PASS" : "FAIL",
    detail: pyVer.ok ? pyVer.out : pyVer.out,
  });

  const dockerInfo = tryExec("docker info --format {{.ServerVersion}}");
  checks.push({
    name: "docker_daemon",
    status: dockerInfo.ok ? "PASS" : "WARN",
    detail: dockerInfo.ok
      ? `Docker daemon ${dockerInfo.out}`
      : "Docker daemon not reachable (required for Compose PostgreSQL & OCI builds)",
  });

  try {
    parseRuntimeConfig(mergedEnv, "runner");
    checks.push({
      name: "runtime_config",
      status: "PASS",
      detail: `Validated TWINCUT_MODE=${requestedMode} configuration`,
    });
  } catch (err) {
    checks.push({
      name: "runtime_config",
      status: "FAIL",
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  if (requestedMode === "live") {
    const nebiusCli = tryExec("nebius version");
    const hasSaEnv =
      Boolean(mergedEnv.NEBIUS_SA_ID) &&
      Boolean(mergedEnv.NEBIUS_PUBLIC_KEY_ID) &&
      Boolean(mergedEnv.NEBIUS_PRIVATE_KEY_FILE) &&
      fs.existsSync(mergedEnv.NEBIUS_PRIVATE_KEY_FILE ?? "");
    const hasIamToken = Boolean(mergedEnv.NEBIUS_IAM_TOKEN);
    checks.push({
      name: "nebius_iam_auth",
      status: nebiusCli.ok || hasSaEnv || hasIamToken ? "PASS" : "BLOCKED",
      detail: nebiusCli.ok
        ? `nebius CLI present (${nebiusCli.out})`
        : hasSaEnv
          ? "Nebius service-account keypair env configured (PEM readable; redacted)"
          : hasIamToken
            ? "NEBIUS_IAM_TOKEN configured (redacted)"
            : "nebius CLI / Compute IAM profile missing; cannot verify project/subnet/quotas",
    });

    if (mergedEnv.NEBIUS_API_KEY && mergedEnv.NEBIUS_SECRET_KEY) {
      const region = mergedEnv.NEBIUS_S3_REGION ?? "eu-north1";
      const endpoint = mergedEnv.NEBIUS_S3_ENDPOINT ?? `https://storage.${region}.nebius.cloud`;
      try {
        checks.push(
          await probeNebiusS3ReadOnly(
            endpoint,
            region,
            mergedEnv.NEBIUS_API_KEY,
            mergedEnv.NEBIUS_SECRET_KEY,
            mergedEnv.NEBIUS_S3_BUCKET || undefined,
          ),
        );
      } catch (err) {
        checks.push({
          name: "nebius_object_storage",
          status: "FAIL",
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    } else {
      checks.push({
        name: "nebius_object_storage",
        status: "WARN",
        detail: "NEBIUS_API_KEY / NEBIUS_SECRET_KEY absent (storage unused)",
      });
    }

    if (stage === "all" || stage === "post-install") {
      const vxVer = tryExec("vx version");
      const kvmExists = process.platform === "linux" && fs.existsSync("/dev/kvm");
      checks.push({
        name: "virtax_cli_and_kvm",
        status: vxVer.ok && kvmExists ? "PASS" : "BLOCKED",
        detail:
          vxVer.ok && kvmExists
            ? `vx=${vxVer.out}, /dev/kvm present`
            : `Host requires Linux KVM (/dev/kvm) and vx CLI (current platform=${process.platform})`,
      });

      checks.push({
        name: "virtax_endpoint_env",
        status: mergedEnv.VIRTAX_API && mergedEnv.VIRTAX_API_KEY ? "PASS" : "BLOCKED",
        detail:
          mergedEnv.VIRTAX_API && mergedEnv.VIRTAX_API_KEY
            ? "VIRTAX_API and VIRTAX_API_KEY configured (redacted)"
            : "VIRTAX_API and VIRTAX_API_KEY are missing for live runner",
      });
    }
  }

  for (const c of checks) {
    logger.info("doctor_check", { check: c.name, status: c.status, detail: c.detail });
  }

  const hasFail = checks.some((c) => c.status === "FAIL");
  const hasBlocked = checks.some((c) => c.status === "BLOCKED");
  if (hasFail) return CliExitCode.CONFIG_ERROR;
  if (requestedMode === "live" && hasBlocked) return CliExitCode.INFRA_OR_EVIDENCE_ERROR;
  return CliExitCode.OK;
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(CliExitCode.CONFIG_ERROR);
  },
);
