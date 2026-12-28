import crypto from "node:crypto";
import { describe, expect, it } from "vitest";
import { DataType, newDb } from "pg-mem";
import { runMigrations, TwinCutJournal, type SqlExecutor } from "../../packages/db/src/index.js";
import { CleanupCoordinator } from "../../apps/runner/src/index.js";
import { MetricsRegistry, StructuredLogger } from "../../packages/telemetry/src/index.js";
import { FakeVirtaxProvider, type ProviderError } from "../../packages/virtax/src/index.js";

function createTestJournal(): Promise<{ journal: TwinCutJournal; wsId: string }> {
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
  return (async () => {
    await runMigrations(exec);
    const journal = new TwinCutJournal(exec);
    const wsId = crypto.randomUUID();
    await journal.ensureWorkspaceAndMember({
      workspaceId: wsId,
      slug: "cleanup-ws",
      displayName: "Cleanup WS",
      subject: "op-1",
      role: "administrator",
    });
    return { journal, wsId };
  })();
}

describe("Phase 10 crash-safe cleanup, ambiguous-create reconciliation, and sentinel survival", () => {
  it("reconciles an ambiguous create twice (apply then no-op) while preserving foreign sentinels", async () => {
    const { journal, wsId } = await createTestJournal();
    const fake = new FakeVirtaxProvider({ clusterName: "fake-local" });
    const sentinel = fake.seedSentinel({ machineName: "unrelated-sentinel" });
    const logger = new StructuredLogger("test-cleanup", { sink: () => undefined });
    const metrics = new MetricsRegistry();
    const cleanup = new CleanupCoordinator(fake, journal, "fake-local", logger, metrics);

    const baseline = await cleanup.captureBaseline();

    const { run } = await journal.createRunIdempotent({
      workspaceId: wsId,
      mode: "local",
      scenario: "booking-v1",
      scenarioVersion: "v1",
      normalizedRequestHash: "h1",
      requestBody: { scenario: "booking-v1", pairs: ["P2"], policies: ["stable"] },
      idempotencyKey: "cleanup-idem-1",
    });
    const claimed = await journal.claimNextRun("worker-1");
    expect(claimed?.generation).toBe(1);

    // Write intent before create, then inject OUTCOME_UNKNOWN after side effect
    const op = await journal.recordOperationIntent({
      operationLabel: "op-ambig-net",
      runId: run.id,
      actor: "runner",
      action: "createNetwork",
      desiredShapeFingerprint: "fp-1",
      generation: 1,
    });

    fake.injectFault({
      action: "createNetwork",
      code: "OUTCOME_UNKNOWN",
      message: "Lost response after network create",
      createSideEffectBeforeFail: true,
    });

    let failed = false;
    try {
      await fake.createNetwork(
        { name: "leaked-net" },
        { ownership: { cluster: "fake-local", runId: run.id, operationLabel: op.operation_label } },
      );
    } catch (err) {
      failed = true;
      await journal.completeOperation(
        op.id,
        "AMBIGUOUS",
        (err as ProviderError).observedExternalId ?? null,
        (err as Error).message,
      );
    }
    expect(failed).toBe(true);

    // Dry-run reports leaked network and ambiguous op without mutating
    const dry = await cleanup.reconcileRun(baseline, run.id, { dryRun: true });
    expect(dry.dryRun).toBe(true);
    expect(dry.ambiguousOperations).toBe(1);
    expect(dry.inventoryDiff.clean).toBe(false);

    // First apply reconciles & disposes owned resource
    const applied1 = await cleanup.reconcileRun(baseline, run.id, { apply: true });
    expect(applied1.applied).toBe(true);
    expect(applied1.inventoryDiff.clean).toBe(true);

    // Second apply is a clean idempotent no-op
    const applied2 = await cleanup.reconcileRun(baseline, run.id, { apply: true });
    expect(applied2.ambiguousOperations).toBe(0);
    expect(applied2.activeResourcesFound).toBe(0);
    expect(applied2.inventoryDiff.clean).toBe(true);

    // Foreign sentinel survived
    const after = await fake.listOwned({});
    expect(after.machines.some((m) => m.id === sentinel.machineId)).toBe(true);
  });
});
