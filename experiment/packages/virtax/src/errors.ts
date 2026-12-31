import { VirtaxError } from "virtax";

export type ProviderErrorCode =
  | "CONFIG_ERROR"
  | "TIMEOUT"
  | "ABORTED"
  | "UNAVAILABLE"
  | "EXHAUSTED"
  | "CONFLICT"
  | "MISSING"
  | "FORBIDDEN"
  | "MALFORMED_DEVICE_LAYOUT"
  | "ISOLATION_VIOLATION"
  | "OUTCOME_UNKNOWN"
  | "PARTIAL_DISK_COPY"
  | "SIMULATION_NOT_ALLOWED_IN_LIVE"
  | "GUEST_EXEC_FAILED";

export class ProviderError extends Error {
  readonly code: ProviderErrorCode;
  readonly retryable: boolean;
  readonly operationLabel?: string;
  readonly observedExternalId?: string;

  constructor(
    code: ProviderErrorCode,
    message: string,
    options?: {
      retryable?: boolean;
      operationLabel?: string;
      observedExternalId?: string;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = "ProviderError";
    this.code = code;
    this.retryable = options?.retryable ?? false;
    this.operationLabel = options?.operationLabel;
    this.observedExternalId = options?.observedExternalId;
  }
}

export function mapVirtaxSdkError(
  err: unknown,
  operationLabel?: string,
  observedExternalId?: string,
): ProviderError {
  if (err instanceof ProviderError) return err;
  if (err instanceof DOMException && err.name === "AbortError") {
    return new ProviderError("ABORTED", "Wait aborted by caller signal", {
      retryable: false,
      operationLabel,
      observedExternalId,
      cause: err,
    });
  }
  if (err instanceof VirtaxError) {
    const f = err.failure;
    if (f.code === "outcome-unknown" || f.code === "timed-out" || f.code === "connection-lost") {
      return new ProviderError("OUTCOME_UNKNOWN", `${f.code}: ${f.message}`, {
        retryable: true,
        operationLabel,
        observedExternalId,
        cause: err,
      });
    }
    if (f.class === "exhausted") {
      return new ProviderError("EXHAUSTED", `${f.code}: ${f.message}`, {
        retryable: false,
        operationLabel,
        observedExternalId,
        cause: err,
      });
    }
    if (f.class === "unavailable") {
      return new ProviderError("UNAVAILABLE", `${f.code}: ${f.message}`, {
        retryable: true,
        operationLabel,
        observedExternalId,
        cause: err,
      });
    }
    if (f.class === "conflict") {
      return new ProviderError("CONFLICT", `${f.code}: ${f.message}`, {
        retryable: false,
        operationLabel,
        observedExternalId,
        cause: err,
      });
    }
    if (f.class === "missing") {
      return new ProviderError("MISSING", `${f.code}: ${f.message}`, {
        retryable: false,
        operationLabel,
        observedExternalId,
        cause: err,
      });
    }
    if (f.class === "forbidden") {
      return new ProviderError("FORBIDDEN", `${f.code}: ${f.message}`, {
        retryable: false,
        operationLabel,
        observedExternalId,
        cause: err,
      });
    }
    return new ProviderError("CONFLICT", `${f.code}: ${f.message}`, {
      retryable: false,
      operationLabel,
      observedExternalId,
      cause: err,
    });
  }
  const msg = err instanceof Error ? err.message : String(err);
  return new ProviderError("UNAVAILABLE", msg, {
    retryable: true,
    operationLabel,
    observedExternalId,
    cause: err,
  });
}

export async function withJitteredRetry<T>(
  fn: () => Promise<T>,
  options: { maxAttempts?: number; baseDelayMs?: number; signal?: AbortSignal } = {},
): Promise<T> {
  const maxAttempts = options.maxAttempts ?? 3;
  const baseDelayMs = options.baseDelayMs ?? 150;
  let lastErr: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    if (options.signal?.aborted) {
      throw new ProviderError("ABORTED", "Operation aborted before retry");
    }
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const mapped = mapVirtaxSdkError(err);
      if (!mapped.retryable || attempt === maxAttempts) {
        throw mapped;
      }
      const jitter = Math.floor(Math.random() * 50);
      const delay = baseDelayMs * 2 ** (attempt - 1) + jitter;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw mapVirtaxSdkError(lastErr);
}
