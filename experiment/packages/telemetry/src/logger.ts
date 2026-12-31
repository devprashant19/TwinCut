import { redactObject } from "./redact.js";

export type LogLevel = "debug" | "info" | "warn" | "error";

export interface LogContext {
  requestId?: string;
  runId?: string;
  trialId?: string;
  errorCode?: string;
  [key: string]: unknown;
}

export interface LogEntry {
  timestampUtc: string;
  level: LogLevel;
  service: string;
  message: string;
  requestId?: string;
  runId?: string;
  trialId?: string;
  errorCode?: string;
  details?: Record<string, unknown>;
}

export type LogSink = (line: string) => void;

export class StructuredLogger {
  private readonly service: string;
  private readonly sink: LogSink;
  private readonly extraSecrets: string[];

  constructor(
    service: string,
    options?: { sink?: LogSink; extraSecrets?: string[] },
  ) {
    this.service = service;
    this.sink = options?.sink ?? ((line) => process.stdout.write(line + "\n"));
    this.extraSecrets = options?.extraSecrets ?? [];
  }

  log(level: LogLevel, message: string, context: LogContext = {}): LogEntry {
    const { requestId, runId, trialId, errorCode, ...rest } = context;
    const raw: LogEntry = {
      timestampUtc: new Date().toISOString(),
      level,
      service: this.service,
      message,
      ...(requestId !== undefined ? { requestId } : {}),
      ...(runId !== undefined ? { runId } : {}),
      ...(trialId !== undefined ? { trialId } : {}),
      ...(errorCode !== undefined ? { errorCode } : {}),
      ...(Object.keys(rest).length > 0 ? { details: rest } : {}),
    };
    const safe = redactObject(raw, this.extraSecrets);
    this.sink(JSON.stringify(safe));
    return safe;
  }

  info(message: string, context?: LogContext): LogEntry {
    return this.log("info", message, context);
  }

  warn(message: string, context?: LogContext): LogEntry {
    return this.log("warn", message, context);
  }

  error(message: string, context?: LogContext): LogEntry {
    return this.log("error", message, context);
  }
}
