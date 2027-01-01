const SENSITIVE_KEY_RE =
  /^(authorization|cookie|set-cookie|x-api-key|retrykey|requestkey|idempotencykey|virtax_api_key|nebius_api_key|nebius_secret_key|oidc_client_secret|session_secret|database_url|migration_database_url|password|secret|token|apikey|operatoremail|operator_detail|email)$/i;

const SECRET_VALUE_PATTERNS: RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-+/=]+/gi,
  /(gho_|ghp_|bxd_|sk_|AKIA)[A-Za-z0-9._\-+/=]{8,}/g,
  /postgres(?:ql)?:\/\/[^:\s]+:[^@\s]+@[^\s]+/gi,
  /(NEBIUS_API_KEY|NEBIUS_SECRET_KEY|VIRTAX_API_KEY|OIDC_CLIENT_SECRET|SESSION_SECRET)=[^\s]+/gi,
];

export function redactString(input: string, extraSecrets: readonly string[] = []): string {
  let out = input;
  for (const pat of SECRET_VALUE_PATTERNS) {
    out = out.replace(pat, "[REDACTED]");
  }
  for (const sec of extraSecrets) {
    if (sec && sec.length >= 6) {
      out = out.split(sec).join("[REDACTED]");
    }
  }
  return out;
}

export function redactObject<T>(value: T, extraSecrets: readonly string[] = []): T {
  if (typeof value === "string") {
    return redactString(value, extraSecrets) as T;
  }
  if (value instanceof Date) {
    return value.toISOString() as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactObject(item, extraSecrets)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = redactObject(v, extraSecrets);
      }
    }
    return out as T;
  }
  return value;
}
