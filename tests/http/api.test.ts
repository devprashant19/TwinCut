import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import { parseRuntimeConfig } from "../../packages/contracts/src/index.js";
import { runMigrations, TwinCutJournal, type SqlExecutor } from "../../packages/db/src/index.js";
import { createApiServer, signHmacToken } from "../../apps/api/src/index.js";
import { MetricsRegistry, StructuredLogger } from "../../packages/telemetry/src/index.js";

function createTestExecutor(): SqlExecutor {
  const mem = newDb({ autoCreateForeignKeyIndices: true, noAstCoverageCheck: true });
  mem.public.registerFunction({
    name: "gen_random_uuid",
    returns: DataType.uuid,
    implementation: () => crypto.randomUUID(),
    impure: true,
  });
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool();
  return {
    async query<T = unknown>(text: string, params?: readonly unknown[]) {
      const normalized = text.replace(/FOR UPDATE SKIP LOCKED/gi, "");
      const res = await pool.query(normalized, params as unknown[] | undefined);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    },
    async withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const txExec: SqlExecutor = {
          async query<R = unknown>(text: string, params?: readonly unknown[]) {
            const normalized = text.replace(/FOR UPDATE SKIP LOCKED/gi, "");
            const res = await client.query(normalized, params as unknown[] | undefined);
            return { rows: res.rows as R[], rowCount: res.rowCount ?? res.rows.length };
          },
          withTransaction: async <U>(nested: (t: SqlExecutor) => Promise<U>) => nested(txExec),
        };
        const out = await fn(txExec);
        await client.query("COMMIT");
        return out;
      } catch (err) {
        await client.query("ROLLBACK");
        throw err;
      } finally {
        client.release();
      }
    },
  };
}

describe("Phase 11 authenticated Control API, RBAC, idempotency, SSE replay & OpenAPI", () => {
  it("enforces auth, RBAC, cross-tenant isolation, idempotency, queue/maintenance limits, SSE resume, and zero secret leakage", async () => {
    const db = createTestExecutor();
    await runMigrations(db);
    const journal = new TwinCutJournal(db);

    const wsA = crypto.randomUUID();
    const wsB = crypto.randomUUID();
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsA,
      slug: "alpha",
      displayName: "Alpha",
      subject: "viewer-a",
      role: "viewer",
    });
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsA,
      slug: "alpha",
      displayName: "Alpha",
      subject: "op-a",
      role: "operator",
    });
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsA,
      slug: "alpha",
      displayName: "Alpha",
      subject: "admin-a",
      role: "administrator",
    });
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsB,
      slug: "beta",
      displayName: "Beta",
      subject: "op-b",
      role: "operator",
    });

    const cfg = parseRuntimeConfig({ TWINCUT_MODE: "local" }, "api");
    const metrics = new MetricsRegistry();
    const queued: string[] = [];
    const canarySecret = "virtax-api-canary-998877";
    const logger = new StructuredLogger("api-test", {
      sink: () => undefined,
      extraSecrets: [canarySecret],
    });

    const app = await createApiServer({
      config: cfg,
      db,
      logger,
      metrics,
      maxQueueDepth: 2,
      onRunQueued: (id) => queued.push(id),
      onReconcileRequested: async (runId) => ({ reconciled: true, runId }),
    });

    const tokViewerA = signHmacToken(
      { sub: "viewer-a", workspaceId: wsA, iss: cfg.OIDC_ISSUER, aud: cfg.OIDC_CLIENT_ID },
      cfg.SESSION_SECRET,
    );
    const tokOpA = signHmacToken(
      { sub: "op-a", workspaceId: wsA, iss: cfg.OIDC_ISSUER, aud: cfg.OIDC_CLIENT_ID },
      cfg.SESSION_SECRET,
    );
    const tokAdminA = signHmacToken(
      { sub: "admin-a", workspaceId: wsA, iss: cfg.OIDC_ISSUER, aud: cfg.OIDC_CLIENT_ID },
      cfg.SESSION_SECRET,
    );
    const tokOpB = signHmacToken(
      { sub: "op-b", workspaceId: wsB, iss: cfg.OIDC_ISSUER, aud: cfg.OIDC_CLIENT_ID },
      cfg.SESSION_SECRET,
    );

    try {
      // Health & OpenAPI & metrics
      expect((await app.inject({ method: "GET", url: "/health/live" })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: "/health/ready" })).statusCode).toBe(200);
      const oa = await app.inject({ method: "GET", url: "/api/v1/openapi.json" });
      expect(oa.statusCode).toBe(200);
      expect(JSON.parse(oa.body).openapi).toBe("3.1.0");

      // Unauthenticated -> 401
      const unauth = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { "x-user-id": "op-a", "x-workspace-role": "administrator" },
        payload: { scenario: "booking-v1", pairs: ["P2"], policies: ["stable"] },
      });
      expect(unauth.statusCode).toBe(401);

      // Viewer forbidden from mutating -> 403
      const viewerMut = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokViewerA}`, "idempotency-key": "k-v" },
        payload: { scenario: "booking-v1", pairs: ["P2"], policies: ["stable"] },
      });
      expect(viewerMut.statusCode).toBe(403);

      // Invalid scenario/duplicate pairs -> 400
      const badBody = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-bad" },
        payload: { scenario: "booking-v1", pairs: ["P2", "P2"], policies: ["stable"] },
      });
      expect(badBody.statusCode).toBe(400);

      // Valid create -> 202
      const create1 = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-run-1" },
        payload: { scenario: "booking-v1", pairs: ["P2"], policies: ["stable"] },
      });
      expect(create1.statusCode).toBe(202);
      const { runId } = JSON.parse(create1.body) as { runId: string };
      expect(queued).toEqual([runId]);

      // Idempotent duplicate key -> 202 same runId, not re-queued
      const replay = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-run-1" },
        payload: { scenario: "booking-v1", pairs: ["P2"], policies: ["stable"] },
      });
      expect(replay.statusCode).toBe(202);
      expect(JSON.parse(replay.body).runId).toBe(runId);
      expect(queued).toHaveLength(1);

      // Changed body with same key -> 409
      const conflict = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-run-1" },
        payload: { scenario: "retail-v1", pairs: ["P2"], policies: ["stable"] },
      });
      expect(conflict.statusCode).toBe(409);

      // Cross-tenant isolation -> 404
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/runs/${runId}`,
            headers: { authorization: `Bearer ${tokOpB}` },
          })
        ).statusCode,
      ).toBe(404);
      expect(
        (
          await app.inject({
            method: "GET",
            url: `/api/v1/runs/${runId}/events`,
            headers: { authorization: `Bearer ${tokOpB}` },
          })
        ).statusCode,
      ).toBe(404);

      // Queue full -> 429
      await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-run-2" },
        payload: { scenario: "booking-v1", pairs: ["A0"], policies: ["guard"] },
      });
      const qFull = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-run-3" },
        payload: { scenario: "booking-v1", pairs: ["A1"], policies: ["stable"] },
      });
      expect(qFull.statusCode).toBe(429);

      // Operator cannot reconcile -> 403; Admin cannot pass client resourceIds -> 400; Admin valid -> 202
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/runs/${runId}/reconcile`,
            headers: { authorization: `Bearer ${tokOpA}` },
            payload: {},
          })
        ).statusCode,
      ).toBe(403);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/runs/${runId}/reconcile`,
            headers: { authorization: `Bearer ${tokAdminA}` },
            payload: { resourceIds: ["vm_foreign"] },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/v1/runs/${runId}/reconcile`,
            headers: { authorization: `Bearer ${tokAdminA}` },
            payload: {},
          })
        ).statusCode,
      ).toBe(202);

      // Cancel -> 202 and SSE Last-Event-ID replay
      const cancelled = await app.inject({
        method: "POST",
        url: `/api/v1/runs/${runId}/cancel`,
        headers: { authorization: `Bearer ${tokOpA}` },
      });
      expect(cancelled.statusCode).toBe(202);
      const sseAll = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/events`,
        headers: { authorization: `Bearer ${tokViewerA}`, accept: "text/event-stream" },
      });
      expect(sseAll.statusCode).toBe(200);
      expect(sseAll.body).toContain("event: RUN_QUEUED");
      expect(sseAll.body).toContain("event: CANCEL_REQUESTED");

      const sseResume = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/events`,
        headers: {
          authorization: `Bearer ${tokViewerA}`,
          accept: "text/event-stream",
          "last-event-id": "1",
        },
      });
      expect(sseResume.body).not.toContain("event: RUN_QUEUED");
      expect(sseResume.body).toContain("event: CANCEL_REQUESTED");

      // Maintenance mode -> 503 for new runs while report & reconcile remain open
      await app.inject({
        method: "POST",
        url: "/api/v1/admin/maintenance",
        headers: { authorization: `Bearer ${tokAdminA}` },
        payload: { allowNewRuns: false },
      });
      const closed = await app.inject({
        method: "POST",
        url: "/api/v1/runs",
        headers: { authorization: `Bearer ${tokOpA}`, "idempotency-key": "k-maint" },
        payload: { scenario: "booking-v1", pairs: ["P2"], policies: ["guard"] },
      });
      expect(closed.statusCode).toBe(503);

      // Report CSV & JSON never contain VIRTAX_API_KEY or canary secret
      const repJson = await app.inject({
        method: "GET",
        url: `/api/v1/runs/${runId}/report`,
        headers: { authorization: `Bearer ${tokViewerA}` },
      });
      expect(repJson.statusCode).toBe(200);
      expect(repJson.body).not.toContain("VIRTAX_API_KEY");
      expect(repJson.body).not.toContain(canarySecret);

      const prom = await app.inject({ method: "GET", url: "/metrics" });
      expect(prom.statusCode).toBe(200);
      expect(prom.body).toContain("twincut_admission_refusals_total 2");
      expect(prom.body).toContain("twincut_journal_reconciliations_total");
      expect(prom.body).toContain("twincut_queue_depth 2");

      // Default DB-backed reconcile dispatch & streaming SSE follow=1 on terminal run
      const appDefault = await createApiServer({ config: cfg, db, logger });
      try {
        const defaultRec = await appDefault.inject({
          method: "POST",
          url: `/api/v1/runs/${runId}/reconcile`,
          headers: { authorization: `Bearer ${tokAdminA}` },
          payload: {},
        });
        expect(defaultRec.statusCode).toBe(202);
        const recBody = JSON.parse(defaultRec.body) as { queued: boolean; runId: string; eventId: number };
        expect(recBody.queued).toBe(true);
        expect(recBody.runId).toBe(runId);

        // Run evidence carries the captured source points
        const historyId = crypto.randomUUID();
        await journal.createHistory({
          id: historyId,
          runId,
          fixtureDigest: "sha256:fixture",
          lineAlias: null,
          hostVersion: "local",
          sdkVersion: "0.1.25",
          sourceIds: { sender: "vm_s", receiver: "vm_r" },
          markerComparison: "equal",
        });
        await journal.recordPoint({
          historyId,
          symbol: "R1",
          externalId: "pt-r1",
          diskManifest: [],
          readinessMs: 1.5,
          capturedSequence: 1,
          simulated: true,
        });
        const detail = await appDefault.inject({
          method: "GET",
          url: `/api/v1/runs/${runId}`,
          headers: { authorization: `Bearer ${tokViewerA}` },
        });
        expect(detail.statusCode).toBe(200);
        expect(JSON.parse(detail.body).points).toEqual([
          expect.objectContaining({ symbol: "R1", external_id: "pt-r1", line_alias: null, simulated: true }),
        ]);

        await journal.claimNextRun("test-worker", 60_000);
        await journal.updateRunStatus(runId, 1, "COMPLETED", 0);

        const portAddr = await appDefault.listen({ port: 0, host: "127.0.0.1" });
        const sseFollowResp = await fetch(`${portAddr}/api/v1/runs/${runId}/events?follow=1`, {
          headers: {
            authorization: `Bearer ${tokViewerA}`,
            accept: "text/event-stream",
          },
        });
        expect(sseFollowResp.status).toBe(200);
        const sseFollowBody = await sseFollowResp.text();
        expect(sseFollowBody).toContain("event: RECONCILE_REQUESTED");
        expect(sseFollowBody).toContain("event: RUN_STATUS");
      } finally {
        await appDefault.close();
      }

      // A journal failure after the stream has started ends the stream instead of leaving it open
      const failingDb: SqlExecutor = {
        withTransaction: (fn) => db.withTransaction(fn),
        query: (text, params) =>
          text.startsWith("SELECT * FROM runs WHERE id")
            ? Promise.reject(new Error("journal unavailable"))
            : db.query(text, params),
      };
      const appFailing = await createApiServer({ config: cfg, db: failingDb, logger });
      try {
        const addr = await appFailing.listen({ port: 0, host: "127.0.0.1" });
        const res = await fetch(`${addr}/api/v1/runs/${runId}/events?follow=1`, {
          headers: { authorization: `Bearer ${tokViewerA}`, accept: "text/event-stream" },
        });
        expect(res.status).toBe(200);
        expect(await res.text()).toContain("event: RUN_QUEUED");
      } finally {
        await appFailing.close();
      }
    } finally {
      await app.close();
    }
  });
});
