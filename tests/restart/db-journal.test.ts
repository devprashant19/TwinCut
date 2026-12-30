import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import {
  JournalError,
  runMigrations,
  TwinCutJournal,
  type SqlExecutor,
} from "../../packages/db/src/index.js";

function createInMemoryPgExecutor(): {
  exec: SqlExecutor;
  backup: () => ReturnType<ReturnType<typeof newDb>["backup"]>;
} {
  const mem = newDb({ autoCreateForeignKeyIndices: true, noAstCoverageCheck: true });
  mem.public.registerFunction({
    name: "gen_random_uuid",
    returns: DataType.uuid,
    implementation: () => crypto.randomUUID(),
    impure: true,
  });
  const adapter = mem.adapters.createPg();
  const pool = new adapter.Pool();

  const exec: SqlExecutor = {
    async query<T = unknown>(
      text: string,
      params?: readonly unknown[],
    ) {
      const normalized = text
        .replace(/FOR UPDATE SKIP LOCKED/gi, "")
        .replace(/GENERATED ALWAYS AS IDENTITY/gi, "SERIAL");
      const res = await pool.query(normalized, params as unknown[] | undefined);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    },
    async withTransaction<T>(fn: (tx: SqlExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        const txExec: SqlExecutor = {
          async query<R = unknown>(
            text: string,
            params?: readonly unknown[],
          ) {
            const normalized = text
              .replace(/FOR UPDATE SKIP LOCKED/gi, "")
              .replace(/GENERATED ALWAYS AS IDENTITY/gi, "SERIAL");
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

  return { exec, backup: () => mem.backup() };
}

describe("Phase 05 relational journal, lease fencing, operation intents, and workspace isolation", () => {
  it("runs migrations idempotently, enforces single-writer claims & generation fencing, and isolates workspaces", async () => {
    const { exec, backup } = createInMemoryPgExecutor();
    const first = await runMigrations(exec);
    expect(first).toEqual(["0001_initial"]);
    const second = await runMigrations(exec);
    expect(second).toEqual([]);

    const journal = new TwinCutJournal(exec);
    const wsA = crypto.randomUUID();
    const wsB = crypto.randomUUID();
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsA,
      slug: "ws-a",
      displayName: "Workspace A",
      subject: "user-a",
      role: "operator",
    });
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsB,
      slug: "ws-b",
      displayName: "Workspace B",
      subject: "user-b",
      role: "operator",
    });

    const body = { scenario: "booking-v1", pairs: ["P2"], policies: ["stable"] };
    const hash = crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
    const created = await journal.createRunIdempotent({
      workspaceId: wsA,
      mode: "local",
      scenario: "booking-v1",
      scenarioVersion: "v1",
      normalizedRequestHash: hash,
      requestBody: body,
      idempotencyKey: "idem-1",
    });
    expect(created.created).toBe(true);

    // Identical idempotency retry returns same run
    const replay = await journal.createRunIdempotent({
      workspaceId: wsA,
      mode: "local",
      scenario: "booking-v1",
      scenarioVersion: "v1",
      normalizedRequestHash: hash,
      requestBody: body,
      idempotencyKey: "idem-1",
    });
    expect(replay.created).toBe(false);
    expect(replay.run.id).toBe(created.run.id);

    // Changed body with same idempotency key conflicts
    await expect(
      journal.createRunIdempotent({
        workspaceId: wsA,
        mode: "local",
        scenario: "booking-v1",
        scenarioVersion: "v1",
        normalizedRequestHash: "different-hash",
        requestBody: { ...body, pairs: ["A0"] },
        idempotencyKey: "idem-1",
      }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

    // Workspace B cannot read Workspace A's run
    await expect(journal.getRunScoped(wsB, created.run.id)).rejects.toBeInstanceOf(JournalError);
    await expect(journal.getRunEventsScoped(wsB, created.run.id)).rejects.toBeInstanceOf(JournalError);

    // Single writer claim: worker-1 claims run; worker-2 sees nothing
    const claimed1 = await journal.claimNextRun("worker-1", 60_000);
    expect(claimed1?.id).toBe(created.run.id);
    expect(claimed1?.generation).toBe(1);
    const claimed2 = await journal.claimNextRun("worker-2", 60_000);
    expect(claimed2).toBeNull();

    // Record operation intent before mutation, simulate ambiguous outcome, and verify backup restore
    const op = await journal.recordOperationIntent({
      operationLabel: "op-net-1",
      runId: created.run.id,
      actor: "runner",
      action: "createNetwork",
      desiredShapeFingerprint: "sha256:abc",
      generation: 1,
    });
    await journal.completeOperation(op.id, "COMPLETED", "net_123");
    await journal.registerResource({
      cluster: "fake-local",
      kind: "network",
      externalId: "net_123",
      ownerRunId: created.run.id,
      creatingOperationId: op.id,
    });

    const histId = crypto.randomUUID();
    await journal.createHistory({
      id: histId,
      runId: created.run.id,
      fixtureDigest: "sha256:fixture",
      lineAlias: null,
      hostVersion: "local",
      sdkVersion: "0.1.25",
      sourceIds: { sender: "vm_s", receiver: "vm_r" },
      markerComparison: "equal",
    });
    const trialId = crypto.randomUUID();
    await journal.createTrial({
      id: trialId,
      runId: created.run.id,
      historyId: histId,
      pair: "P2",
      policy: "stable",
      attempt: 1,
      lineAlias: "booking",
      expected: "DUP",
    });
    await journal.updateTrialState({
      trialId,
      status: "CLASSIFIED",
      observed: "DUP",
      matched: true,
      unsafe: true,
    });
    await journal.appendEvent(
      created.run.id,
      "TRIAL_CLASSIFIED",
      { observed: "DUP", matched: true },
      trialId,
    );
    await journal.updateRunStatus(created.run.id, 1, "COMPLETED", 0);

    // Event log projection matches stored trial summary
    const proj = await journal.projectRunFromEvents(wsA, created.run.id);
    expect(proj.lastStatus).toBe("COMPLETED");
    expect(proj.trialOutcomes[trialId]).toBe("DUP");

    // Reconcile dispatch -> runner claim -> completion -> DB metrics
    expect(await journal.isCancelRequested(created.run.id)).toBe(false);
    const reqRec = await journal.requestReconcile(wsA, created.run.id, "user-a");
    expect(reqRec.queued).toBe(true);
    const claimedRec = await journal.claimPendingReconcile();
    expect(claimedRec?.runId).toBe(created.run.id);
    await journal.completeReconcile(created.run.id, { dryRun: false, applied: true }, 0);
    expect(await journal.claimPendingReconcile()).toBeNull();
    const agg = await journal.getAggregateMetrics();
    expect(agg.reconciliationsTotal).toBe(1);
    expect(agg.residualResources).toBe(1);
    expect(agg.trialCounts).toEqual([{ mode: "local", observed: "DUP", count: 1 }]);

    // Stale generation write is fenced
    await expect(journal.updateRunStatus(created.run.id, 0, "FAILED")).rejects.toMatchObject({
      code: "LEASE_LOST",
    });

    // Snapshot & restore verification
    const snap = backup();
    snap.restore();
    const afterRestore = await journal.getRunScoped(wsA, created.run.id);
    expect(afterRestore.run.status).toBe("COMPLETED");
    expect(afterRestore.trials[0]?.observed).toBe("DUP");
  });
});
