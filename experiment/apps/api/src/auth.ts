import crypto from "node:crypto";
import type { Role } from "@twincut/contracts";

export interface AuthenticatedIdentity {
  subject: string;
  workspaceId: string;
  role: Role;
}

export type TokenVerifier = (token: string) => Promise<{
  sub: string;
  workspaceId: string;
} | null>;

/**
 * Verifies HS256 JWT tokens signed by SESSION_SECRET (or test/OIDC verifier override).
 * Rejects forged identity headers outside trusted token verification.
 */
export function createHmacTokenVerifier(options: {
  secret: string;
  issuer: string;
  audience: string;
}): TokenVerifier {
  return async (token: string) => {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const [hdrB64, payloadB64, sigB64] = parts as [string, string, string];
    const expectedSig = crypto
      .createHmac("sha256", options.secret)
      .update(`${hdrB64}.${payloadB64}`)
      .digest("base64url");
    const sigBuf = Buffer.from(sigB64);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return null;
    }
    try {
      const payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")) as {
        sub?: string;
        workspaceId?: string;
        iss?: string;
        aud?: string;
        exp?: number;
      };
      if (!payload.sub || !payload.workspaceId) return null;
      if (payload.iss !== options.issuer || payload.aud !== options.audience) return null;
      if (typeof payload.exp !== "number" || payload.exp * 1000 < Date.now()) return null;
      return { sub: payload.sub, workspaceId: payload.workspaceId };
    } catch {
      return null;
    }
  };
}

export function signHmacToken(
  claims: { sub: string; workspaceId: string; iss: string; aud: string; ttlSeconds?: number },
  secret: string,
): string {
  const hdr = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const nowSec = Math.floor(Date.now() / 1000);
  const body = Buffer.from(
    JSON.stringify({
      sub: claims.sub,
      workspaceId: claims.workspaceId,
      iss: claims.iss,
      aud: claims.aud,
      iat: nowSec,
      exp: nowSec + (claims.ttlSeconds ?? 3600),
    }),
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", secret).update(`${hdr}.${body}`).digest("base64url");
  return `${hdr}.${body}.${sig}`;
}
