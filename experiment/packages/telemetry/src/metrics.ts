export type StageName =
  | "capture"
  | "readiness"
  | "disk_copy"
  | "boot"
  | "peer_bind"
  | "action"
  | "observation"
  | "cleanup";

export interface StageSpan {
  stage: StageName;
  startedAtUtc: string;
  endedAtUtc: string;
  durationMs: number;
  status: "ok" | "error";
  errorCode?: string;
}

export class MetricsRegistry {
  private readonly runCounts = new Map<string, number>();
  private readonly stageDurations = new Map<StageName, number[]>();
  private readonly alertEvents: Array<{
    alert: string;
    severity: "warn" | "critical";
    message: string;
    timestampUtc: string;
    trialId?: string;
  }> = [];

  private queueDepth = 0;
  private oldestPendingMs = 0;
  private reconciliationCount = 0;
  private admissionRefusals = 0;
  private residualResources = 0;

  incrementRunOutcome(mode: string, verdict: string): void {
    const key = `${mode}|${verdict}`;
    this.runCounts.set(key, (this.runCounts.get(key) ?? 0) + 1);
  }

  recordStageDuration(stage: StageName, durationMs: number): void {
    const list = this.stageDurations.get(stage) ?? [];
    list.push(durationMs);
    this.stageDurations.set(stage, list);
  }

  setQueueState(queueDepth: number, oldestPendingMs: number): void {
    this.queueDepth = queueDepth;
    this.oldestPendingMs = oldestPendingMs;
  }

  incrementReconciliation(): void {
    this.reconciliationCount += 1;
  }

  incrementAdmissionRefusal(): void {
    this.admissionRefusals += 1;
  }

  setResidualResources(count: number): void {
    this.residualResources = count;
  }

  triggerAlert(alert: string, severity: "warn" | "critical", message: string, trialId?: string): void {
    this.alertEvents.push({
      alert,
      severity,
      message,
      timestampUtc: new Date().toISOString(),
      ...(trialId ? { trialId } : {}),
    });
  }

  getAlerts() {
    return [...this.alertEvents];
  }

  toPrometheusText(): string {
    const lines: string[] = [
      "# HELP twincut_runs_total Total TwinCut trial outcomes by mode and verdict",
      "# TYPE twincut_runs_total counter",
    ];
    for (const [key, count] of this.runCounts.entries()) {
      const [mode, verdict] = key.split("|");
      lines.push(`twincut_runs_total{mode="${mode}",verdict="${verdict}"} ${count}`);
    }
    lines.push(
      "# HELP twincut_queue_depth Current queued runs",
      "# TYPE twincut_queue_depth gauge",
      `twincut_queue_depth ${this.queueDepth}`,
      "# HELP twincut_oldest_pending_ms Age in ms of oldest pending operation",
      "# TYPE twincut_oldest_pending_ms gauge",
      `twincut_oldest_pending_ms ${this.oldestPendingMs}`,
      "# HELP twincut_reconciliations_total Total reconciliation passes",
      "# TYPE twincut_reconciliations_total counter",
      `twincut_reconciliations_total ${this.reconciliationCount}`,
      "# HELP twincut_admission_refusals_total Total admission refusals",
      "# TYPE twincut_admission_refusals_total counter",
      `twincut_admission_refusals_total ${this.admissionRefusals}`,
      "# HELP twincut_residual_resources Current unexplained or pending cleanup resources",
      "# TYPE twincut_residual_resources gauge",
      `twincut_residual_resources ${this.residualResources}`,
      "# HELP twincut_stage_duration_ms_sum Sum of stage durations in ms",
      "# TYPE twincut_stage_duration_ms_sum counter",
    );
    for (const [stage, values] of this.stageDurations.entries()) {
      const sum = values.reduce((a, b) => a + b, 0);
      lines.push(`twincut_stage_duration_ms_sum{stage="${stage}"} ${sum.toFixed(2)}`);
      lines.push(`twincut_stage_duration_ms_count{stage="${stage}"} ${values.length}`);
    }
    return lines.join("\n") + "\n";
  }
}

export async function withStageSpan<T>(
  stage: StageName,
  metrics: MetricsRegistry,
  fn: () => Promise<T>,
): Promise<{ result: T; span: StageSpan }> {
  const startedAtUtc = new Date().toISOString();
  const t0 = performance.now();
  try {
    const result = await fn();
    const durationMs = Number((performance.now() - t0).toFixed(2));
    metrics.recordStageDuration(stage, durationMs);
    return {
      result,
      span: {
        stage,
        startedAtUtc,
        endedAtUtc: new Date().toISOString(),
        durationMs,
        status: "ok",
      },
    };
  } catch (err) {
    const durationMs = Number((performance.now() - t0).toFixed(2));
    metrics.recordStageDuration(stage, durationMs);
    const errorCode = err instanceof Error ? err.name : "STAGE_ERROR";
    throw Object.assign(err instanceof Error ? err : new Error(String(err)), {
      stageSpan: {
        stage,
        startedAtUtc,
        endedAtUtc: new Date().toISOString(),
        durationMs,
        status: "error",
        errorCode,
      } satisfies StageSpan,
    });
  }
}
