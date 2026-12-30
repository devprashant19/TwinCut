import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import cors from "@fastify/cors";
import rateLimit from "@fastify/rate-limit";
import {
  CreateRunRequestSchema,
  escapeCsvCell,
  type ApiErrorEnvelope,
  type Role,
  type RunStatus,
  type RuntimeConfig,
  type TwinCutMode,
} from "@twincut/contracts";
import { JournalError, TwinCutJournal, type SqlExecutor } from "@twincut/db";
import { MetricsRegistry, redactObject, StructuredLogger } from "@twincut/telemetry";
import { createHmacTokenVerifier, type AuthenticatedIdentity, type TokenVerifier } from "./auth.js";

export interface ApiServerOptions {
  config: RuntimeConfig;
  db: SqlExecutor;
  logger?: StructuredLogger;
  metrics?: MetricsRegistry;
  tokenVerifier?: TokenVerifier;
  maxQueueDepth?: number;
  allowNewRuns?: boolean;
  releaseTag?: string;
  onRunQueued?: (runId: string) => void;
  onReconcileRequested?: (runId: string) => Promise<Record<string, unknown>>;
}

function sendApiError(
  reply: FastifyReply,
  statusCode: number,
  code: string,
  safeMessage: string,
  requestId: string,
  retryable = false,
) {
  const envelope: ApiErrorEnvelope = { code, safeMessage, requestId, retryable };
  return reply.code(statusCode).send(envelope);
}

const TERMINAL_RUN_STATUSES = new Set<RunStatus>(["COMPLETED", "FAILED", "CANCELLED"]);

export async function createApiServer(opts: ApiServerOptions): Promise<FastifyInstance> {
  const app = Fastify({
    logger: false,
    bodyLimit: 64 * 1024,
  });

  const logger = opts.logger ?? new StructuredLogger("api");
  const metrics = opts.metrics ?? new MetricsRegistry();
  const journal = new TwinCutJournal(opts.db);
  const maxQueueDepth = opts.maxQueueDepth ?? 10;
  let admissionOpen = opts.allowNewRuns ?? opts.config.ALLOW_NEW_RUNS;
  const releaseTag = opts.releaseTag ?? "v1.0.0-local";

  const verifier =
    opts.tokenVerifier ??
    createHmacTokenVerifier({
      secret: opts.config.SESSION_SECRET,
      issuer: opts.config.OIDC_ISSUER,
      audience: opts.config.OIDC_CLIENT_ID,
    });

  await app.register(cors, {
    origin: opts.config.APP_ORIGIN,
    credentials: true,
    methods: ["GET", "POST"],
  });

  await app.register(rateLimit, {
    max: 120,
    timeWindow: "1 minute",
  });

  const openApiPath = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../../packages/contracts/openapi.json",
  );

  async function authenticate(
    req: FastifyRequest,
    reply: FastifyReply,
    allowedRoles?: readonly Role[],
  ): Promise<AuthenticatedIdentity | null> {
    const authHdr = req.headers.authorization;
    const token =
      authHdr && authHdr.startsWith("Bearer ") ? authHdr.slice("Bearer ".length).trim() : null;
    if (!token) {
      await sendApiError(reply, 401, "UNAUTHENTICATED", "Valid Bearer token required", req.id);
      return null;
    }
    const claims = await verifier(token);
    if (!claims) {
      await sendApiError(reply, 401, "INVALID_TOKEN", "Token verification failed", req.id);
      return null;
    }
    const role = await journal.getMemberRole(claims.workspaceId, claims.sub);
    if (!role) {
      await sendApiError(reply, 403, "FORBIDDEN", "Subject is not a member of workspace", req.id);
      return null;
    }
    if (allowedRoles && !allowedRoles.includes(role)) {
      await sendApiError(reply, 403, "FORBIDDEN", `Role ${role} lacks required privilege`, req.id);
      return null;
    }
    return { subject: claims.sub, workspaceId: claims.workspaceId, role };
  }

  app.get("/health/live", async () => ({ ok: true }));

  app.get("/health/ready", async (_req, reply) => {
    try {
      await opts.db.query("SELECT 1");
      return { ok: true, mode: opts.config.TWINCUT_MODE };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  app.get("/metrics", async (_req, reply) => {
    try {
      const agg = await journal.getAggregateMetrics();
      metrics.setQueueState(agg.queueDepth, agg.oldestPendingMs);
      metrics.setResidualResources(agg.residualResources);
      const dbLines: string[] = [
        "# HELP twincut_journal_trials_total Completed trials persisted in PostgreSQL journal by mode and verdict",
        "# TYPE twincut_journal_trials_total counter",
      ];
      for (const item of agg.trialCounts) {
        dbLines.push(`twincut_journal_trials_total{mode="${item.mode}",verdict="${item.observed}"} ${item.count}`);
      }
      dbLines.push(
        "# HELP twincut_journal_reconciliations_total Reconciliations recorded in PostgreSQL journal",
        "# TYPE twincut_journal_reconciliations_total counter",
        `twincut_journal_reconciliations_total ${agg.reconciliationsTotal}`,
      );
      return reply
        .type("text/plain; version=0.0.4")
        .send(`${metrics.toPrometheusText()}${dbLines.join("\n")}\n`);
    } catch {
      return reply.type("text/plain; version=0.0.4").send(metrics.toPrometheusText());
    }
  });

  app.get("/api/v1/openapi.json", async (_req, reply) => {
    const raw = fs.readFileSync(openApiPath, "utf8");
    return reply.type("application/json").send(raw);
  });

  app.post("/api/v1/admin/maintenance", async (req, reply) => {
    const id = await authenticate(req, reply, ["administrator"]);
    if (!id) return;
    const body = (req.body ?? {}) as { allowNewRuns?: unknown };
    if (typeof body.allowNewRuns !== "boolean") {
      return sendApiError(reply, 400, "INVALID_BODY", "allowNewRuns boolean required", req.id);
    }
    admissionOpen = body.allowNewRuns;
    logger.info("maintenance_mode_updated", { requestId: req.id, allowNewRuns: admissionOpen });
    return { allowNewRuns: admissionOpen };
  });

  app.post("/api/v1/runs", async (req, reply) => {
    const id = await authenticate(req, reply, ["operator", "administrator"]);
    if (!id) return;

    if (!admissionOpen) {
      metrics.incrementAdmissionRefusal();
      return sendApiError(
        reply,
        503,
        "ADMISSION_CLOSED",
        "New runs are temporarily paused by maintenance policy",
        req.id,
        true,
      );
    }

    const idemKey = req.headers["idempotency-key"];
    if (typeof idemKey !== "string" || !idemKey.trim()) {
      return sendApiError(reply, 400, "MISSING_IDEMPOTENCY_KEY", "Idempotency-Key header is required", req.id);
    }

    const parsed = CreateRunRequestSchema.safeParse(req.body);
    if (!parsed.success) {
      return sendApiError(
        reply,
        400,
        "INVALID_RUN_REQUEST",
        parsed.error.issues.map((i) => i.message).join("; "),
        req.id,
      );
    }

    const queued = await journal.listRunsScoped(id.workspaceId, { status: "QUEUED", limit: 100 });
    if (queued.length >= maxQueueDepth) {
      metrics.incrementAdmissionRefusal();
      return sendApiError(reply, 429, "QUEUE_FULL", "Workspace run queue limit reached", req.id, true);
    }

    const normalizedHash = crypto
      .createHash("sha256")
      .update(JSON.stringify(parsed.data))
      .digest("hex");

    try {
      const { run, created } = await journal.createRunIdempotent({
        workspaceId: id.workspaceId,
        mode: opts.config.TWINCUT_MODE,
        scenario: parsed.data.scenario,
        scenarioVersion: "v1",
        normalizedRequestHash: normalizedHash,
        requestBody: parsed.data as unknown as Record<string, unknown>,
        idempotencyKey: idemKey.trim(),
      });
      if (created) {
        opts.onRunQueued?.(run.id);
      }
      logger.info("run_accepted", { requestId: req.id, runId: run.id, created });
      return reply.code(202).send({
        runId: run.id,
        status: run.status,
        statusUrl: `/api/v1/runs/${run.id}`,
      });
    } catch (err) {
      if (err instanceof JournalError && err.code === "IDEMPOTENCY_CONFLICT") {
        return sendApiError(reply, 409, "IDEMPOTENCY_CONFLICT", err.message, req.id);
      }
      throw err;
    }
  });

  app.get("/api/v1/runs", async (req, reply) => {
    const id = await authenticate(req, reply);
    if (!id) return;
    const q = (req.query ?? {}) as { mode?: TwinCutMode; status?: RunStatus; limit?: string };
    const runs = await journal.listRunsScoped(id.workspaceId, {
      mode: q.mode,
      status: q.status,
      limit: q.limit ? Number(q.limit) : 50,
    });
    return {
      mode: opts.config.TWINCUT_MODE,
      release: releaseTag,
      runs: runs.map((r) => redactObject(r)),
    };
  });

  app.get("/api/v1/runs/:id", async (req, reply) => {
    const id = await authenticate(req, reply);
    if (!id) return;
    const { id: runId } = req.params as { id: string };
    try {
      const data = await journal.getRunScoped(id.workspaceId, runId);
      const points = await journal.getRunPointsScoped(id.workspaceId, runId);
      return redactObject({
        run: data.run,
        mode: data.run.mode,
        release: releaseTag,
        expectedCount: data.expectedCount,
        matchedCount: data.matchedCount,
        unsafeCount: data.unsafeCount,
        cleanupDebt: data.run.cleanup_debt,
        trials: data.trials,
        points,
      });
    } catch (err) {
      if (err instanceof JournalError && err.code === "NOT_FOUND") {
        return sendApiError(reply, 404, "RUN_NOT_FOUND", "Run not found", req.id);
      }
      throw err;
    }
  });

  app.get("/api/v1/runs/:id/events", async (req, reply) => {
    const id = await authenticate(req, reply);
    if (!id) return;
    const { id: runId } = req.params as { id: string };
    const hdrLast = req.headers["last-event-id"];
    const q = (req.query ?? {}) as { after?: string; follow?: string; stream?: string };
    let lastId = Number(typeof hdrLast === "string" ? hdrLast : q.after ?? 0);
    if (!Number.isFinite(lastId)) lastId = 0;

    try {
      const initial = await journal.getRunEventsScoped(id.workspaceId, runId, lastId);
      const accept = String(req.headers.accept ?? "");
      const wantSse = accept.includes("text/event-stream");
      const wantFollow = wantSse && (q.follow === "1" || q.stream === "1");

      if (wantFollow) {
        reply.hijack();
        reply.raw.writeHead(200, {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        });

        let closed = false;
        req.raw.on("close", () => {
          closed = true;
        });

        const writeEvents = (rows: typeof initial) => {
          for (const ev of rows) {
            const payload = `id: ${ev.event_id}\nevent: ${ev.stage}\ndata: ${JSON.stringify(redactObject(ev))}\n\n`;
            reply.raw.write(payload);
            lastId = Math.max(lastId, Number(ev.event_id));
          }
        };

        // Headers are already sent, so a journal failure can only end the stream; clients then poll.
        try {
          writeEvents(initial);
          let ticks = 0;
          while (!closed) {
            const scoped = await journal.getRunScoped(id.workspaceId, runId);
            if (TERMINAL_RUN_STATUSES.has(scoped.run.status)) {
              const tail = await journal.getRunEventsScoped(id.workspaceId, runId, lastId);
              writeEvents(tail);
              break;
            }
            await new Promise((r) => setTimeout(r, 750));
            if (closed) break;
            const nextRows = await journal.getRunEventsScoped(id.workspaceId, runId, lastId);
            if (nextRows.length > 0) {
              writeEvents(nextRows);
            } else {
              ticks += 1;
              if (ticks % 20 === 0) {
                reply.raw.write(": keepalive\n\n");
              }
            }
          }
        } catch (err) {
          logger.error("event_stream_failed", {
            runId,
            errorCode: "STREAM_ERROR",
            detail: err instanceof Error ? err.message : String(err),
          });
        } finally {
          reply.raw.end();
        }
        return;
      }

      if (wantSse) {
        const sse = initial
          .map(
            (ev) =>
              `id: ${ev.event_id}\nevent: ${ev.stage}\ndata: ${JSON.stringify(redactObject(ev))}\n\n`,
          )
          .join("");
        return reply
          .header("Content-Type", "text/event-stream")
          .header("Cache-Control", "no-cache")
          .send(sse);
      }
      return { events: redactObject(initial) };
    } catch (err) {
      if (err instanceof JournalError && err.code === "NOT_FOUND") {
        return sendApiError(reply, 404, "RUN_NOT_FOUND", "Run not found", req.id);
      }
      throw err;
    }
  });

  app.get("/api/v1/runs/:id/trials/:trialId", async (req, reply) => {
    const id = await authenticate(req, reply);
    if (!id) return;
    const { id: runId, trialId } = req.params as { id: string; trialId: string };
    try {
      const data = await journal.getTrialScoped(id.workspaceId, runId, trialId);
      return redactObject(data);
    } catch (err) {
      if (err instanceof JournalError && err.code === "NOT_FOUND") {
        return sendApiError(reply, 404, "TRIAL_NOT_FOUND", "Trial not found", req.id);
      }
      throw err;
    }
  });

  app.post("/api/v1/runs/:id/cancel", async (req, reply) => {
    const id = await authenticate(req, reply, ["operator", "administrator"]);
    if (!id) return;
    const { id: runId } = req.params as { id: string };
    try {
      const run = await journal.requestCancel(id.workspaceId, runId);
      return reply.code(202).send({
        runId: run.id,
        status: run.status,
        cancelRequested: run.cancel_requested,
      });
    } catch (err) {
      if (err instanceof JournalError && err.code === "NOT_FOUND") {
        return sendApiError(reply, 404, "RUN_NOT_FOUND", "Run not found", req.id);
      }
      throw err;
    }
  });

  app.post("/api/v1/runs/:id/reconcile", async (req, reply) => {
    const id = await authenticate(req, reply, ["administrator"]);
    if (!id) return;
    const body = (req.body ?? {}) as Record<string, unknown>;
    if ("resourceIds" in body || "externalId" in body || "machineId" in body) {
      return sendApiError(
        reply,
        400,
        "CLIENT_RESOURCE_IDS_FORBIDDEN",
        "Reconciliation operates solely on saved ownership evidence",
        req.id,
      );
    }
    const { id: runId } = req.params as { id: string };
    try {
      const outcome = opts.onReconcileRequested
        ? await (async () => {
            await journal.getRunScoped(id.workspaceId, runId);
            return opts.onReconcileRequested!(runId);
          })()
        : await journal.requestReconcile(id.workspaceId, runId, id.subject);
      return reply.code(202).send(redactObject(outcome));
    } catch (err) {
      if (err instanceof JournalError && err.code === "NOT_FOUND") {
        return sendApiError(reply, 404, "RUN_NOT_FOUND", "Run not found", req.id);
      }
      throw err;
    }
  });

  app.get("/api/v1/runs/:id/report", async (req, reply) => {
    const id = await authenticate(req, reply);
    if (!id) return;
    const { id: runId } = req.params as { id: string };
    try {
      const data = await journal.getRunScoped(id.workspaceId, runId);
      const accept = String(req.headers.accept ?? "");
      const q = (req.query ?? {}) as { format?: string };
      const wantCsv = accept.includes("text/csv") || q.format === "csv";
      const evidenceComplete = data.trials.every((t) => t.observed !== null && t.observed !== "UNKNOWN");

      if (wantCsv) {
        const header = [
          "runId",
          "mode",
          "release",
          "pair",
          "policy",
          "lineAlias",
          "expected",
          "observed",
          "matched",
          "unsafe",
          "cleanupStatus",
          "explanation",
        ];
        const rows = data.trials.map((t) =>
          [
            data.run.id,
            data.run.mode,
            releaseTag,
            t.pair,
            t.policy,
            t.line_alias,
            t.expected,
            t.observed ?? "SKIPPED",
            String(t.matched ?? false),
            String(t.unsafe ?? true),
            t.cleanup_status,
            t.explanation ?? "",
          ]
            .map(escapeCsvCell)
            .join(","),
        );
        return reply
          .header("Content-Type", "text/csv; charset=utf-8")
          .send([header.join(","), ...rows].join("\n") + "\n");
      }

      return redactObject({
        runId: data.run.id,
        mode: data.run.mode,
        release: releaseTag,
        scenario: data.run.scenario,
        status: data.run.status,
        evidenceCompleteness: evidenceComplete,
        expectedCount: data.expectedCount,
        matchedCount: data.matchedCount,
        unsafeCount: data.unsafeCount,
        cleanupDebt: data.run.cleanup_debt,
        trials: data.trials,
      });
    } catch (err) {
      if (err instanceof JournalError && err.code === "NOT_FOUND") {
        return sendApiError(reply, 404, "RUN_NOT_FOUND", "Run not found", req.id);
      }
      throw err;
    }
  });

  return app;
}
