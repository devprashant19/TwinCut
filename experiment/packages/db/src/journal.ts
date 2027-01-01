import crypto from "node:crypto";
import type {
  ActorObservation,
  CleanupStatus,
  PairSymbol,
  PointSymbol,
  PolicyName,
  Role,
  RunStatus,
  SafetyOutcome,
  ScenarioId,
  TrialStatus,
  TwinCutMode,
} from "@twincut/contracts";
import { redactObject } from "@twincut/telemetry";
import type { SqlExecutor } from "./migrate.js";

export class JournalError extends Error {
  readonly code:
    | "IDEMPOTENCY_CONFLICT"
    | "LEASE_LOST"
    | "NOT_FOUND"
    | "FORBIDDEN"
    | "INVALID_STATE";

  constructor(
    code: "IDEMPOTENCY_CONFLICT" | "LEASE_LOST" | "NOT_FOUND" | "FORBIDDEN" | "INVALID_STATE",
    message: string,
  ) {
    super(message);
    this.name = "JournalError";
    this.code = code;
  }
}

export interface RunRow {
  id: string;
  workspace_id: string;
  mode: TwinCutMode;
  scenario: ScenarioId;
  scenario_version: string;
  normalized_request_hash: string;
  request_body_json: Record<string, unknown>;
  idempotency_key: string;
  status: RunStatus;
  cancel_requested: boolean;
  lease_owner: string | null;
  lease_expires_at: string | null;
  generation: number;
  cleanup_debt: number;
  created_at: string;
  updated_at: string;
}

export interface RunPointRow {
  history_id: string;
  line_alias: string | null;
  symbol: "P" | "A" | "R0" | "R1" | "R2";
  external_id: string;
  readiness_ms: number;
  captured_sequence: number;
  simulated: boolean;
  created_at: string | Date;
}

export interface TrialRow {
  id: string;
  run_id: string;
  history_id: string | null;
  pair: PairSymbol;
  policy: PolicyName;
  attempt: number;
  line_alias: string;
  status: TrialStatus;
  expected: SafetyOutcome;
  observed: SafetyOutcome | null;
  matched: boolean | null;
  unsafe: boolean | null;
  cleanup_status: CleanupStatus;
  timings_json: Record<string, unknown>;
  explanation: string | null;
  created_at: string;
  updated_at: string;
}

export interface OperationRow {
  id: string;
  operation_label: string;
  run_id: string;
  trial_id: string | null;
  actor: string;
  action: string;
  desired_shape_fingerprint: string;
  generation: number;
  state: "INTENT" | "COMPLETED" | "AMBIGUOUS" | "FAILED" | "RECONCILED";
  observed_external_id: string | null;
  last_error: string | null;
}

export interface ResourceRow {
  id: string;
  cluster: string;
  kind: "network" | "machine" | "disk" | "point";
  external_id: string;
  owner_run_id: string;
  owner_trial_id: string | null;
  creating_operation_id: string | null;
  removal_state: "ACTIVE" | "REMOVING" | "REMOVED" | "UNCERTAIN" | "QUARANTINED";
}

export interface EventRow {
  event_id: number;
  run_id: string;
  trial_id: string | null;
  stage: string;
  timestamp_utc: string;
  redacted_body_json: Record<string, unknown>;
}

export class TwinCutJournal {
  constructor(private readonly db: SqlExecutor) {}

  async ensureWorkspaceAndMember(input: {
    workspaceId: string;
    slug: string;
    displayName: string;
    subject: string;
    role: Role;
  }): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `INSERT INTO workspaces (id, slug, display_name)
         VALUES ($1, $2, $3)
         ON CONFLICT (id) DO NOTHING`,
        [input.workspaceId, input.slug, input.displayName],
      );
      await tx.query(
        `INSERT INTO memberships (id, workspace_id, subject, role)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (workspace_id, subject) DO UPDATE SET role = EXCLUDED.role`,
        [crypto.randomUUID(), input.workspaceId, input.subject, input.role],
      );
    });
  }

  async getMemberRole(workspaceId: string, subject: string): Promise<Role | null> {
    const res = await this.db.query<{ role: Role }>(
      "SELECT role FROM memberships WHERE workspace_id = $1 AND subject = $2",
      [workspaceId, subject],
    );
    return res.rows[0]?.role ?? null;
  }

  async createRunIdempotent(input: {
    workspaceId: string;
    mode: TwinCutMode;
    scenario: ScenarioId;
    scenarioVersion: string;
    normalizedRequestHash: string;
    requestBody: Record<string, unknown>;
    idempotencyKey: string;
  }): Promise<{ run: RunRow; created: boolean }> {
    return this.db.withTransaction(async (tx) => {
      const existing = await tx.query<RunRow>(
        "SELECT * FROM runs WHERE workspace_id = $1 AND idempotency_key = $2",
        [input.workspaceId, input.idempotencyKey],
      );
      if (existing.rows[0]) {
        if (existing.rows[0].normalized_request_hash !== input.normalizedRequestHash) {
          throw new JournalError(
            "IDEMPOTENCY_CONFLICT",
            "Idempotency-Key already used with a different request payload",
          );
        }
        return { run: existing.rows[0], created: false };
      }

      const id = crypto.randomUUID();
      const inserted = await tx.query<RunRow>(
        `INSERT INTO runs (
          id, workspace_id, mode, scenario, scenario_version,
          normalized_request_hash, request_body_json, idempotency_key, status
        ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, 'QUEUED')
        RETURNING *`,
        [
          id,
          input.workspaceId,
          input.mode,
          input.scenario,
          input.scenarioVersion,
          input.normalizedRequestHash,
          JSON.stringify(redactObject(input.requestBody)),
          input.idempotencyKey,
        ],
      );
      const run = inserted.rows[0]!;
      await tx.query(
        `INSERT INTO events (run_id, trial_id, stage, redacted_body_json)
         VALUES ($1, NULL, 'RUN_QUEUED', $2::jsonb)`,
        [run.id, JSON.stringify({ scenario: input.scenario, mode: input.mode })],
      );
      return { run, created: true };
    });
  }

  async claimNextRun(workerId: string, leaseDurationMs = 60_000): Promise<RunRow | null> {
    return this.db.withTransaction(async (tx) => {
      const nowIso = new Date().toISOString();
      const expiryIso = new Date(Date.now() + leaseDurationMs).toISOString();
      const candidate = await tx.query<RunRow>(
        `SELECT * FROM runs
         WHERE (status = 'QUEUED')
            OR (status IN ('PREPARING', 'CAPTURING', 'RUNNING', 'CLEANING')
                AND (lease_expires_at IS NULL OR lease_expires_at < $1::timestamptz))
         ORDER BY created_at ASC
         LIMIT 1
         FOR UPDATE SKIP LOCKED`,
        [nowIso],
      );
      const row = candidate.rows[0];
      if (!row) return null;

      // Never replace a possibly active writer if unfinished AMBIGUOUS ops exist without reconciliation
      const amb = await tx.query<{ cnt: number }>(
        "SELECT COUNT(*)::int AS cnt FROM operations WHERE run_id = $1 AND state = 'AMBIGUOUS'",
        [row.id],
      );
      if ((amb.rows[0]?.cnt ?? 0) > 0 && row.lease_owner && row.lease_owner !== workerId) {
        await tx.query(
          "UPDATE runs SET status = 'RECONCILING', updated_at = NOW() WHERE id = $1",
          [row.id],
        );
        return null;
      }

      const nextStatus: RunStatus = row.status === "QUEUED" ? "PREPARING" : row.status;
      const updated = await tx.query<RunRow>(
        `UPDATE runs
         SET lease_owner = $1,
             lease_expires_at = $2::timestamptz,
             generation = generation + 1,
             status = $3,
             updated_at = NOW()
         WHERE id = $4 AND generation = $5
         RETURNING *`,
        [workerId, expiryIso, nextStatus, row.id, row.generation],
      );
      return updated.rows[0] ?? null;
    });
  }

  async assertGeneration(runId: string, expectedGeneration: number): Promise<void> {
    const res = await this.db.query<{ generation: number; status: RunStatus }>(
      "SELECT generation, status FROM runs WHERE id = $1",
      [runId],
    );
    const row = res.rows[0];
    if (!row) throw new JournalError("NOT_FOUND", `Run ${runId} not found`);
    if (row.generation !== expectedGeneration) {
      throw new JournalError(
        "LEASE_LOST",
        `Generation fenced: expected ${expectedGeneration}, observed ${row.generation}`,
      );
    }
  }

  async updateRunStatus(
    runId: string,
    generation: number,
    status: RunStatus,
    cleanupDebt?: number,
  ): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      const res = await tx.query(
        `UPDATE runs
         SET status = $1,
             cleanup_debt = COALESCE($2, cleanup_debt),
             updated_at = NOW()
         WHERE id = $3 AND generation = $4`,
        [status, cleanupDebt ?? null, runId, generation],
      );
      if (res.rowCount === 0) {
        throw new JournalError("LEASE_LOST", `Lost lease updating run ${runId}`);
      }
      await tx.query(
        `INSERT INTO events (run_id, trial_id, stage, redacted_body_json)
         VALUES ($1, NULL, 'RUN_STATUS', $2::jsonb)`,
        [runId, JSON.stringify({ status, ...(cleanupDebt !== undefined ? { cleanupDebt } : {}) })],
      );
    });
  }

  async recordOperationIntent(input: {
    operationLabel: string;
    runId: string;
    trialId?: string;
    actor: string;
    action: string;
    desiredShapeFingerprint: string;
    generation: number;
  }): Promise<OperationRow> {
    return this.db.withTransaction(async (tx) => {
      const runCheck = await tx.query<{ generation: number }>(
        "SELECT generation FROM runs WHERE id = $1",
        [input.runId],
      );
      if (!runCheck.rows[0] || runCheck.rows[0].generation !== input.generation) {
        throw new JournalError("LEASE_LOST", "Lease generation mismatch before operation intent");
      }
      const id = crypto.randomUUID();
      const res = await tx.query<OperationRow>(
        `INSERT INTO operations (
          id, operation_label, run_id, trial_id, actor, action,
          desired_shape_fingerprint, generation, state
        ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'INTENT')
        RETURNING *`,
        [
          id,
          input.operationLabel,
          input.runId,
          input.trialId ?? null,
          input.actor,
          input.action,
          input.desiredShapeFingerprint,
          input.generation,
        ],
      );
      return res.rows[0]!;
    });
  }

  async completeOperation(
    operationId: string,
    state: "COMPLETED" | "AMBIGUOUS" | "FAILED" | "RECONCILED",
    observedExternalId: string | null,
    lastError: string | null = null,
  ): Promise<void> {
    await this.db.query(
      `UPDATE operations
       SET state = $1,
           observed_external_id = COALESCE($2, observed_external_id),
           last_error = $3,
           updated_at = NOW()
       WHERE id = $4`,
      [state, observedExternalId, lastError, operationId],
    );
  }

  async registerResource(input: {
    cluster: string;
    kind: "network" | "machine" | "disk" | "point";
    externalId: string;
    ownerRunId: string;
    ownerTrialId?: string;
    creatingOperationId?: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO resources (
        id, cluster, kind, external_id, owner_run_id, owner_trial_id, creating_operation_id, removal_state
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'ACTIVE')
      ON CONFLICT (cluster, kind, external_id) DO NOTHING`,
      [
        crypto.randomUUID(),
        input.cluster,
        input.kind,
        input.externalId,
        input.ownerRunId,
        input.ownerTrialId ?? null,
        input.creatingOperationId ?? null,
      ],
    );
  }

  async setResourceRemovalState(
    cluster: string,
    kind: "network" | "machine" | "disk" | "point",
    externalId: string,
    removalState: "ACTIVE" | "REMOVING" | "REMOVED" | "UNCERTAIN" | "QUARANTINED",
  ): Promise<void> {
    await this.db.query(
      `UPDATE resources
       SET removal_state = $1, updated_at = NOW()
       WHERE cluster = $2 AND kind = $3 AND external_id = $4`,
      [removalState, cluster, kind, externalId],
    );
  }

  async listRunResources(runId: string): Promise<ResourceRow[]> {
    const res = await this.db.query<ResourceRow>(
      "SELECT * FROM resources WHERE owner_run_id = $1 ORDER BY created_at ASC",
      [runId],
    );
    return res.rows;
  }

  async listAmbiguousOperations(runId: string): Promise<OperationRow[]> {
    const res = await this.db.query<OperationRow>(
      "SELECT * FROM operations WHERE run_id = $1 AND state = 'AMBIGUOUS' ORDER BY created_at ASC",
      [runId],
    );
    return res.rows;
  }

  async createHistory(input: {
    id: string;
    runId: string;
    fixtureDigest: string;
    lineAlias: string | null;
    hostVersion: string;
    sdkVersion: string;
    sourceIds: Record<string, string>;
    markerComparison: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO histories (
        id, run_id, fixture_digest, line_alias, host_version, sdk_version,
        manifest_status, source_ids_json, marker_comparison
      ) VALUES ($1, $2, $3, $4, $5, $6, 'CAPTURING', $7::jsonb, $8)`,
      [
        input.id,
        input.runId,
        input.fixtureDigest,
        input.lineAlias,
        input.hostVersion,
        input.sdkVersion,
        JSON.stringify(input.sourceIds),
        input.markerComparison,
      ],
    );
  }

  async sealHistory(historyId: string, status: "SEALED" | "INVALIDATED"): Promise<void> {
    await this.db.query("UPDATE histories SET manifest_status = $1 WHERE id = $2", [
      status,
      historyId,
    ]);
  }

  async recordPoint(input: {
    historyId: string;
    symbol: PointSymbol;
    externalId: string;
    diskManifest: unknown[];
    readinessMs: number;
    capturedSequence: number;
    simulated: boolean;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO points (
        id, history_id, symbol, external_id, disk_manifest_json,
        readiness_ms, captured_sequence, simulated
      ) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8)`,
      [
        crypto.randomUUID(),
        input.historyId,
        input.symbol,
        input.externalId,
        JSON.stringify(input.diskManifest),
        input.readinessMs,
        input.capturedSequence,
        input.simulated,
      ],
    );
  }

  async createTrial(input: {
    id: string;
    runId: string;
    historyId: string;
    pair: PairSymbol;
    policy: PolicyName;
    attempt: number;
    lineAlias: string;
    expected: SafetyOutcome;
  }): Promise<TrialRow> {
    const res = await this.db.query<TrialRow>(
      `INSERT INTO trials (
        id, run_id, history_id, pair, policy, attempt, line_alias,
        status, expected, cleanup_status
      ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'PLANNED', $8, 'PENDING')
      RETURNING *`,
      [
        input.id,
        input.runId,
        input.historyId,
        input.pair,
        input.policy,
        input.attempt,
        input.lineAlias,
        input.expected,
      ],
    );
    return res.rows[0]!;
  }

  async updateTrialState(input: {
    trialId: string;
    status: TrialStatus;
    observed?: SafetyOutcome;
    matched?: boolean;
    unsafe?: boolean;
    cleanupStatus?: CleanupStatus;
    timings?: Record<string, number>;
    explanation?: string;
  }): Promise<void> {
    await this.db.query(
      `UPDATE trials
       SET status = $1,
           observed = COALESCE($2, observed),
           matched = COALESCE($3, matched),
           unsafe = COALESCE($4, unsafe),
           cleanup_status = COALESCE($5, cleanup_status),
           timings_json = COALESCE($6::jsonb, timings_json),
           explanation = COALESCE($7, explanation),
           updated_at = NOW()
       WHERE id = $8`,
      [
        input.status,
        input.observed ?? null,
        input.matched ?? null,
        input.unsafe ?? null,
        input.cleanupStatus ?? null,
        input.timings ? JSON.stringify(input.timings) : null,
        input.explanation ?? null,
        input.trialId,
      ],
    );
  }

  async appendObservation(attempt: number, obs: ActorObservation): Promise<void> {
    await this.db.query(
      `INSERT INTO observations (
        id, trial_id, attempt, actor, stage, schema_version,
        rows_json, confirmation, completeness, marker_matches, captured_at_utc
      ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11::timestamptz)`,
      [
        crypto.randomUUID(),
        obs.trialId,
        attempt,
        obs.actor,
        obs.stage,
        obs.schemaVersion,
        JSON.stringify(obs.effectRows),
        obs.acknowledgedReceipt,
        obs.complete,
        obs.markerMatches,
        obs.capturedAtUtc,
      ],
    );
  }

  async insertWitness(input: {
    historyId: string;
    intent: string;
    payload: string;
    originalReceipt: number | null;
    coverageStatus: "COMPLETE_EMPTY" | "COMMITTED" | "UNAVAILABLE";
    provenance: string;
  }): Promise<void> {
    await this.db.query(
      `INSERT INTO witnesses (
        id, history_id, intent, payload, original_receipt, coverage_status, provenance
      ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        crypto.randomUUID(),
        input.historyId,
        input.intent,
        input.payload,
        input.originalReceipt,
        input.coverageStatus,
        input.provenance,
      ],
    );
  }

  async appendEvent(
    runId: string,
    stage: string,
    body: Record<string, unknown>,
    trialId: string | null = null,
  ): Promise<EventRow> {
    const safe = redactObject(body);
    const res = await this.db.query<EventRow>(
      `INSERT INTO events (run_id, trial_id, stage, redacted_body_json)
       VALUES ($1, $2, $3, $4::jsonb)
       RETURNING *`,
      [runId, trialId, stage, JSON.stringify(safe)],
    );
    return res.rows[0]!;
  }

  async requestCancel(workspaceId: string, runId: string): Promise<RunRow> {
    return this.db.withTransaction(async (tx) => {
      const res = await tx.query<RunRow>(
        `UPDATE runs
         SET cancel_requested = TRUE, updated_at = NOW()
         WHERE id = $1 AND workspace_id = $2
         RETURNING *`,
        [runId, workspaceId],
      );
      if (!res.rows[0]) {
        throw new JournalError("NOT_FOUND", `Run ${runId} not found in workspace`);
      }
      await tx.query(
        `INSERT INTO events (run_id, trial_id, stage, redacted_body_json)
         VALUES ($1, NULL, 'CANCEL_REQUESTED', '{}'::jsonb)`,
        [runId],
      );
      return res.rows[0];
    });
  }

  async isCancelRequested(runId: string): Promise<boolean> {
    const res = await this.db.query<{ cancel_requested: boolean }>(
      "SELECT cancel_requested FROM runs WHERE id = $1",
      [runId],
    );
    return Boolean(res.rows[0]?.cancel_requested);
  }

  async requestReconcile(
    workspaceId: string,
    runId: string,
    requestedBy: string,
  ): Promise<{ queued: true; runId: string; eventId: number }> {
    return this.db.withTransaction(async (tx) => {
      const runRes = await tx.query<{ id: string }>(
        "SELECT id FROM runs WHERE id = $1 AND workspace_id = $2",
        [runId, workspaceId],
      );
      if (!runRes.rows[0]) {
        throw new JournalError("NOT_FOUND", `Run ${runId} not found in workspace`);
      }
      const ev = await tx.query<{ event_id: number }>(
        `INSERT INTO events (run_id, trial_id, stage, redacted_body_json)
         VALUES ($1, NULL, 'RECONCILE_REQUESTED', $2::jsonb)
         RETURNING event_id`,
        [runId, JSON.stringify(redactObject({ requestedBy }))],
      );
      return { queued: true, runId, eventId: Number(ev.rows[0]!.event_id) };
    });
  }

  /** The oldest request that is not done and not among those to pass over. */
  async claimPendingReconcile(passOver: ReadonlySet<number> = new Set()): Promise<{ runId: string; requestEventId: number } | null> {
    const pending = await this.db.query<{ run_id: string; event_id: number }>(
      `SELECT e.run_id, e.event_id
       FROM events e
       JOIN runs r ON r.id = e.run_id
       LEFT JOIN (
         SELECT run_id, MAX(event_id) AS last_done
         FROM events
         WHERE stage = 'RECONCILED'
         GROUP BY run_id
       ) d ON d.run_id = e.run_id
       WHERE e.stage = 'RECONCILE_REQUESTED'
         AND r.status NOT IN ('PREPARING', 'CAPTURING', 'RUNNING', 'CLEANING')
         AND (d.last_done IS NULL OR d.last_done < e.event_id)
       ORDER BY e.event_id ASC`,
    );
    const row = pending.rows.find((r) => !passOver.has(Number(r.event_id)));
    return row ? { runId: row.run_id, requestEventId: Number(row.event_id) } : null;
  }

  async completeReconcile(
    runId: string,
    report: Record<string, unknown>,
    cleanupDebt: number,
  ): Promise<void> {
    await this.db.withTransaction(async (tx) => {
      await tx.query(
        `UPDATE runs
         SET cleanup_debt = $1, updated_at = NOW()
         WHERE id = $2 AND status NOT IN ('PREPARING', 'CAPTURING', 'RUNNING')`,
        [cleanupDebt, runId],
      );
      await tx.query(
        `INSERT INTO events (run_id, trial_id, stage, redacted_body_json)
         VALUES ($1, NULL, 'RECONCILED', $2::jsonb)`,
        [runId, JSON.stringify(redactObject(report))],
      );
    });
  }

  async getAggregateMetrics(): Promise<{
    queueDepth: number;
    oldestPendingMs: number;
    residualResources: number;
    reconciliationsTotal: number;
    trialCounts: Array<{ mode: TwinCutMode; observed: string; count: number }>;
  }> {
    const queuedRes = await this.db.query<{ created_at: string | Date }>(
      "SELECT created_at FROM runs WHERE status IN ('QUEUED', 'PREPARING', 'CAPTURING', 'RUNNING', 'CLEANING') ORDER BY created_at ASC",
    );
    const queueDepth = queuedRes.rows.length;
    const oldest = queuedRes.rows[0]?.created_at;
    const oldestMs = oldest ? Math.max(0, Date.now() - new Date(oldest).getTime()) : 0;

    const resRows = await this.db.query<{ kind: string }>(
      "SELECT kind FROM resources WHERE removal_state IN ('ACTIVE', 'UNCERTAIN', 'QUARANTINED')",
    );
    const recRows = await this.db.query<{ event_id: number }>(
      "SELECT event_id FROM events WHERE stage = 'RECONCILED'",
    );
    const trialRows = await this.db.query<{ mode: TwinCutMode; observed: string | null }>(
      "SELECT r.mode, t.observed FROM trials t JOIN runs r ON r.id = t.run_id WHERE t.observed IS NOT NULL",
    );
    const grouped = new Map<string, { mode: TwinCutMode; observed: string; count: number }>();
    for (const tr of trialRows.rows) {
      if (!tr.observed) continue;
      const key = `${tr.mode}|${tr.observed}`;
      const existing = grouped.get(key);
      if (existing) {
        existing.count += 1;
      } else {
        grouped.set(key, { mode: tr.mode, observed: tr.observed, count: 1 });
      }
    }

    return {
      queueDepth,
      oldestPendingMs: Math.round(oldestMs),
      residualResources: resRows.rows.length,
      reconciliationsTotal: recRows.rows.length,
      trialCounts: [...grouped.values()],
    };
  }

  async listRunsScoped(
    workspaceId: string,
    options?: { mode?: TwinCutMode; status?: RunStatus; limit?: number },
  ): Promise<RunRow[]> {
    const limit = Math.min(Math.max(options?.limit ?? 50, 1), 100);
    const res = await this.db.query<RunRow>(
      `SELECT * FROM runs
       WHERE workspace_id = $1
         AND ($2::text IS NULL OR mode = $2)
         AND ($3::text IS NULL OR status = $3)
       ORDER BY created_at DESC
       LIMIT $4`,
      [workspaceId, options?.mode ?? null, options?.status ?? null, limit],
    );
    return res.rows;
  }

  async getRunScoped(workspaceId: string, runId: string): Promise<{
    run: RunRow;
    trials: TrialRow[];
    expectedCount: number;
    matchedCount: number;
    unsafeCount: number;
  }> {
    const runRes = await this.db.query<RunRow>(
      "SELECT * FROM runs WHERE id = $1 AND workspace_id = $2",
      [runId, workspaceId],
    );
    const run = runRes.rows[0];
    if (!run) {
      throw new JournalError("NOT_FOUND", `Run ${runId} not found in workspace`);
    }
    const trialsRes = await this.db.query<TrialRow>(
      "SELECT * FROM trials WHERE run_id = $1 ORDER BY created_at ASC",
      [runId],
    );
    const trials = trialsRes.rows;
    return {
      run,
      trials,
      expectedCount: trials.length,
      matchedCount: trials.filter((t) => t.matched === true).length,
      unsafeCount: trials.filter((t) => t.unsafe === true).length,
    };
  }

  /** Source points captured for a run, grouped by the retail line (null for booking). */
  async getRunPointsScoped(workspaceId: string, runId: string): Promise<RunPointRow[]> {
    const res = await this.db.query<RunPointRow>(
      `SELECT h.id AS history_id, h.line_alias, p.symbol, p.external_id, p.readiness_ms,
              p.captured_sequence, p.simulated, p.created_at
       FROM points p
       JOIN histories h ON h.id = p.history_id
       JOIN runs r ON r.id = h.run_id
       WHERE h.run_id = $1 AND r.workspace_id = $2
       ORDER BY p.created_at ASC`,
      [runId, workspaceId],
    );
    return res.rows;
  }

  async getTrialScoped(
    workspaceId: string,
    runId: string,
    trialId: string,
  ): Promise<{ trial: TrialRow; observations: Record<string, unknown>[] }> {
    const runCheck = await this.db.query<{ id: string }>(
      "SELECT id FROM runs WHERE id = $1 AND workspace_id = $2",
      [runId, workspaceId],
    );
    if (!runCheck.rows[0]) {
      throw new JournalError("NOT_FOUND", `Run ${runId} not found in workspace`);
    }
    const tRes = await this.db.query<TrialRow>(
      "SELECT * FROM trials WHERE id = $1 AND run_id = $2",
      [trialId, runId],
    );
    const trial = tRes.rows[0];
    if (!trial) {
      throw new JournalError("NOT_FOUND", `Trial ${trialId} not found`);
    }
    const obsRes = await this.db.query<Record<string, unknown>>(
      "SELECT * FROM observations WHERE trial_id = $1 ORDER BY captured_at_utc ASC",
      [trialId],
    );
    return { trial, observations: obsRes.rows };
  }

  async getRunEventsScoped(
    workspaceId: string,
    runId: string,
    afterEventId = 0,
  ): Promise<EventRow[]> {
    const runCheck = await this.db.query<{ id: string }>(
      "SELECT id FROM runs WHERE id = $1 AND workspace_id = $2",
      [runId, workspaceId],
    );
    if (!runCheck.rows[0]) {
      throw new JournalError("NOT_FOUND", `Run ${runId} not found in workspace`);
    }
    const res = await this.db.query<EventRow>(
      "SELECT * FROM events WHERE run_id = $1 AND event_id > $2 ORDER BY event_id ASC",
      [runId, afterEventId],
    );
    return res.rows;
  }

  async projectRunFromEvents(workspaceId: string, runId: string): Promise<{
    lastStatus: string | null;
    eventCount: number;
    trialOutcomes: Record<string, string>;
  }> {
    const events = await this.getRunEventsScoped(workspaceId, runId, 0);
    let lastStatus: string | null = null;
    const trialOutcomes: Record<string, string> = {};
    for (const ev of events) {
      if (ev.stage === "RUN_STATUS" && typeof ev.redacted_body_json.status === "string") {
        lastStatus = ev.redacted_body_json.status;
      } else if (ev.stage === "RUN_QUEUED") {
        lastStatus = "QUEUED";
      }
      if (
        ev.stage === "TRIAL_CLASSIFIED" &&
        ev.trial_id &&
        typeof ev.redacted_body_json.observed === "string"
      ) {
        trialOutcomes[ev.trial_id] = ev.redacted_body_json.observed;
      }
    }
    return { lastStatus, eventCount: events.length, trialOutcomes };
  }
}
