import crypto from "node:crypto";
import type {
  ActorObservation,
  PairSymbol,
  PolicyName,
  ReceiverSymbol,
  SenderSymbol,
} from "@twincut/contracts";
import type { TwinCutJournal } from "@twincut/db";
import {
  classifyTrial,
  computeCanonicalDigest,
  evaluateAgainstExpected,
  type ClassificationResult,
  type ClassifierInput,
  type EvaluatedCell,
  type RecordedTrialArtifact,
} from "@twincut/domain";
import { type MetricsRegistry, type StructuredLogger, withStageSpan } from "@twincut/telemetry";
import { ProviderError, type VirtaxProvider } from "@twincut/virtax";
import type { CapturedHistoryContext } from "./capture.js";
import { type CleanupCoordinator, newOperationLabel } from "./cleanup.js";
import type { PythonGuestHarness } from "./guest-bridge.js";

export interface RunTrialParams {
  runId: string;
  attempt: number;
  slotId: string;
  pair: PairSymbol;
  policy: PolicyName;
  history: CapturedHistoryContext;
  intent: string;
  expectedPayload: string;
  lineAlias: string;
  cluster: string;
  witnessAvailable?: boolean;
  hardenedConcurrent?: boolean;
}

export interface TrialExecutionRecord {
  trialId: string;
  pair: PairSymbol;
  policy: PolicyName;
  lineAlias: string;
  classification: ClassificationResult;
  evaluation: EvaluatedCell;
  artifact: RecordedTrialArtifact;
  timingsMs: Record<string, number>;
  cleanupClean: boolean;
}

function toActorObservation(
  trialId: string,
  actor: "sender" | "receiver",
  stage: "before" | "after",
  expectedMarker: string,
  rawResp: { ok: boolean; phase: string; errorCode: string | null; result: Record<string, unknown> } | null,
): ActorObservation {
  if (!rawResp || !rawResp.ok) {
    return {
      trialId,
      actor,
      stage,
      schemaVersion: "v1",
      complete: false,
      phase: "UNKNOWN",
      bootMarker: null,
      expectedMarker,
      markerMatches: null,
      acknowledgedReceipt: null,
      effectRows: [],
      cachePresent: null,
      errorCode: rawResp?.errorCode ?? "PROBE_MISSING",
      capturedAtUtc: new Date().toISOString(),
    };
  }
  const r = rawResp.result;
  const bootMarker = typeof r.bootMarker === "string" ? r.bootMarker : null;
  return {
    trialId,
    actor,
    stage,
    schemaVersion: "v1",
    complete: true,
    phase: rawResp.phase as ActorObservation["phase"],
    bootMarker,
    expectedMarker,
    markerMatches: bootMarker !== null ? bootMarker === expectedMarker : null,
    acknowledgedReceipt: typeof r.acknowledgedReceipt === "number" ? r.acknowledgedReceipt : null,
    effectRows: Array.isArray(r.effectRows) ? (r.effectRows as ActorObservation["effectRows"]) : [],
    cachePresent: typeof r.cachePresent === "boolean" ? r.cachePresent : null,
    errorCode: rawResp.errorCode,
    capturedAtUtc: new Date().toISOString(),
  };
}

export async function executeIsolatedTrial(
  deps: {
    provider: VirtaxProvider;
    journal: TwinCutJournal | null;
    cleanup: CleanupCoordinator;
    logger: StructuredLogger;
    metrics: MetricsRegistry;
    harness?: PythonGuestHarness;
  },
  params: RunTrialParams,
): Promise<TrialExecutionRecord> {
  if (!params.history.manifest.sealed) {
    throw new Error("Cannot execute trial against an unsealed history manifest");
  }

  const trialId = crypto.randomUUID();
  const historyId = params.history.manifest.historyId;
  const senderSymbol = params.pair[0] as SenderSymbol;
  const receiverSymbol = `R${params.pair[1]}` as ReceiverSymbol;
  const senderPoint = params.history.pointsBySymbol[senderSymbol];
  const receiverPoint = params.history.pointsBySymbol[receiverSymbol];

  if (!senderPoint || !receiverPoint) {
    throw new Error(`Missing source points for pair ${params.pair} in history ${historyId}`);
  }

  const timingsMs: Record<string, number> = {};
  const createdMachineIds: string[] = [];
  const createdDiskIds: string[] = [];
  let createdNetworkId: string | null = null;
  let seqSender = 1;
  const seqReceiver = 1;

  const opOwnership = (op: string, actor?: "sender" | "receiver") => ({
    cluster: params.cluster,
    runId: params.runId,
    trialId,
    ...(actor ? { actor } : {}),
    operationLabel: newOperationLabel(params.runId, op),
  });

  if (deps.journal) {
    const expected = evaluateAgainstExpected(params.pair, params.policy, {
      observed: "PASS",
      unsafe: false,
      explanation: "",
      evidenceComplete: true,
      invariantViolations: [],
      counterexample: null,
    }).expected;
    await deps.journal.createTrial({
      id: trialId,
      runId: params.runId,
      historyId,
      pair: params.pair,
      policy: params.policy,
      attempt: params.attempt,
      lineAlias: params.lineAlias,
      expected,
    });
  }

  let beforeSender: ActorObservation | null = null;
  let beforeReceiver: ActorObservation | null = null;
  let afterSender: ActorObservation | null = null;
  let afterReceiver: ActorObservation | null = null;
  let peerBound = false;
  let actionAttempted = false;
  let actionRefused = false;
  let refusalReason: string | null = null;
  let cleanupClean = false;

  try {
    if (deps.journal) {
      await deps.journal.updateTrialState({ trialId, status: "ALLOCATING" });
    }

    const net = await deps.provider.createNetwork(
      { name: `tr-net-${trialId.slice(0, 8)}` },
      { ownership: opOwnership("create-trial-net") },
    );
    createdNetworkId = net.id;

    // Restore receiver then sender from frozen points (never mutating source disks)
    const { result: receiver, span: rBootSpan } = await withStageSpan("boot", deps.metrics, () =>
      deps.provider.restore(
        {
          name: `tr-recv-${trialId.slice(0, 8)}`,
          point: receiverPoint,
          networkId: net.id,
        },
        { ownership: opOwnership("restore-receiver", "receiver") },
      ),
    );
    createdMachineIds.push(receiver.id);
    for (const d of receiver.disks) createdDiskIds.push(d.diskId);
    timingsMs.restoreReceiverMs = rBootSpan.durationMs;

    if (deps.harness) {
      await deps.harness.restore({
        pointId: receiverPoint.id,
        machineId: receiver.id,
        historyId,
        trialId,
        hardened: params.hardenedConcurrent,
      });
    }

    const { result: sender, span: sBootSpan } = await withStageSpan("boot", deps.metrics, () =>
      deps.provider.restore(
        {
          name: `tr-send-${trialId.slice(0, 8)}`,
          point: senderPoint,
          networkId: net.id,
        },
        { ownership: opOwnership("restore-sender", "sender") },
      ),
    );
    createdMachineIds.push(sender.id);
    for (const d of sender.disks) createdDiskIds.push(d.diskId);
    timingsMs.restoreSenderMs = sBootSpan.durationMs;

    if (deps.harness) {
      await deps.harness.restore({
        pointId: senderPoint.id,
        machineId: sender.id,
        historyId,
        trialId,
      });
    }

    // Verify strict network isolation (no public route, deny-all egress, same private trial net)
    if (!receiver.egressDenied || !sender.egressDenied || receiver.hasPublicRoute || sender.hasPublicRoute) {
      throw new ProviderError("ISOLATION_VIOLATION", "Trial sibling failed private isolation verification");
    }

    if (deps.journal) {
      await deps.journal.updateTrialState({ trialId, status: "GATED" });
    }

    // Bind restored live microVMs from source history capture to this isolated trial ID
    const sourceTrialId = `src-${historyId.slice(0, 8)}`;
    await deps.provider.execControl(
      {
        machineId: receiver.id,
        actor: "receiver",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId,
          sequence: 0,
          command: "adopt-trial",
          payload: {
            sourceTrialId,
            ...(params.hardenedConcurrent ? { hardened: true } : {}),
          },
        },
      },
      { ownership: opOwnership("adopt-trial-r", "receiver") },
    );
    await deps.provider.execControl(
      {
        machineId: sender.id,
        actor: "sender",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId,
          sequence: 0,
          command: "adopt-trial",
          payload: { sourceTrialId },
        },
      },
      { ownership: opOwnership("adopt-trial-s", "sender") },
    );

    // Bind sender to new receiver private identity + nonce verification
    const { result: bindResp, span: bindSpan } = await withStageSpan("peer_bind", deps.metrics, () =>
      deps.provider.execControl(
        {
          machineId: sender.id,
          actor: "sender",
          request: {
            schemaVersion: "v1",
            historyId,
            trialId,
            sequence: seqSender++,
            command: "bind-peer",
            payload: {
              peerUrl: `http://${receiver.privateIp}:8081`,
              peerMachineId: receiver.id,
            },
          },
        },
        { ownership: opOwnership("bind-trial-peer", "sender") },
      ),
    );
    timingsMs.peerBindMs = bindSpan.durationMs;
    peerBound = Boolean(bindResp.ok);

    // Before-state independent probes
    const bSResp = await deps.provider.execControl(
      {
        machineId: sender.id,
        actor: "sender",
        request: { schemaVersion: "v1", historyId, trialId, sequence: seqSender, command: "inspect", payload: {} },
      },
      { ownership: opOwnership("probe-before-s", "sender") },
    );
    const bRResp = await deps.provider.execControl(
      {
        machineId: receiver.id,
        actor: "receiver",
        request: { schemaVersion: "v1", historyId, trialId, sequence: seqReceiver, command: "inspect", payload: {} },
      },
      { ownership: opOwnership("probe-before-r", "receiver") },
    );
    beforeSender = toActorObservation(trialId, "sender", "before", params.history.sourceSenderMarker, bSResp);
    beforeReceiver = toActorObservation(trialId, "receiver", "before", params.history.sourceReceiverMarker, bRResp);

    if (deps.journal) {
      await deps.journal.appendObservation(params.attempt, beforeSender);
      await deps.journal.appendObservation(params.attempt, beforeReceiver);
      await deps.journal.updateTrialState({ trialId, status: "EXECUTING" });
    }

    // Execute exactly one policy action
    const witnessAvailable = params.witnessAvailable ?? true;
    const priorCommitted = receiverSymbol !== "R0" || params.pair === "P0";
    const { result: actResp, span: actionSpan } = await withStageSpan("action", deps.metrics, () =>
      deps.provider.execControl(
        {
          machineId: sender.id,
          actor: "sender",
          request: {
            schemaVersion: "v1",
            historyId,
            trialId,
            sequence: seqSender++,
            command: "run-policy",
            payload: {
              policy: params.policy,
              witnessAvailable,
              witnessPriorCommitted: params.policy === "witness" ? priorCommitted : false,
            },
          },
        },
        { ownership: opOwnership("run-policy", "sender") },
      ),
    );
    timingsMs.actionMs = actionSpan.durationMs;
    actionAttempted = Boolean(actResp.result.actionAttempted ?? true);
    actionRefused = Boolean(actResp.result.refused ?? false);
    refusalReason =
      typeof actResp.result.refusalReason === "string"
        ? actResp.result.refusalReason
        : actionRefused
          ? actResp.errorCode
          : null;

    if (deps.journal) {
      await deps.journal.updateTrialState({ trialId, status: "OBSERVING" });
    }

    // After-state independent probes (persist observations BEFORE classification)
    const { result: aSResp, span: obsSpan1 } = await withStageSpan("observation", deps.metrics, () =>
      deps.provider.execControl(
        {
          machineId: sender.id,
          actor: "sender",
          request: { schemaVersion: "v1", historyId, trialId, sequence: seqSender, command: "inspect", payload: {} },
        },
        { ownership: opOwnership("probe-after-s", "sender") },
      ),
    );
    const { result: aRResp, span: obsSpan2 } = await withStageSpan("observation", deps.metrics, () =>
      deps.provider.execControl(
        {
          machineId: receiver.id,
          actor: "receiver",
          request: { schemaVersion: "v1", historyId, trialId, sequence: seqReceiver, command: "inspect", payload: {} },
        },
        { ownership: opOwnership("probe-after-r", "receiver") },
      ),
    );
    timingsMs.observationMs = Number((obsSpan1.durationMs + obsSpan2.durationMs).toFixed(2));
    afterSender = toActorObservation(trialId, "sender", "after", params.history.sourceSenderMarker, aSResp);
    afterReceiver = toActorObservation(trialId, "receiver", "after", params.history.sourceReceiverMarker, aRResp);

    if (deps.journal) {
      await deps.journal.appendObservation(params.attempt, afterSender);
      await deps.journal.appendObservation(params.attempt, afterReceiver);
    }
  } finally {
    const { result: disp, span: cleanSpan } = await withStageSpan("cleanup", deps.metrics, () =>
      deps.cleanup.disposeTrialResources({
        runId: params.runId,
        trialId,
        machineIds: createdMachineIds,
        diskIds: createdDiskIds,
        networkIds: createdNetworkId ? [createdNetworkId] : [],
        pointIds: [],
      }),
    );
    timingsMs.cleanupMs = cleanSpan.durationMs;
    cleanupClean = disp.clean;
  }

  const classifierInput: ClassifierInput = {
    intent: params.intent,
    expectedPayload: params.expectedPayload,
    policy: params.policy,
    beforeSender,
    beforeReceiver,
    afterSender,
    afterReceiver,
    actionAttempted,
    actionRefused,
    refusalReason,
    peerBound,
    witness: {
      required: params.policy === "witness",
      available: params.witnessAvailable ?? true,
      priorCommitted: receiverSymbol !== "R0" || params.pair === "P0",
      originalReceipt: receiverSymbol === "R0" ? null : params.history.capturedReceipt,
      intent: params.intent,
      payload: params.expectedPayload,
    },
    operationSummary: `run-policy(${params.policy}) on ${params.lineAlias}`,
  };

  const classification = classifyTrial(classifierInput);
  const evaluation = evaluateAgainstExpected(params.pair, params.policy, classification);
  deps.metrics.incrementRunOutcome(params.history.manifest.mode, classification.observed);

  if (deps.journal) {
    await deps.journal.updateTrialState({
      trialId,
      status: "CLOSED",
      observed: classification.observed,
      matched: evaluation.matched,
      unsafe: classification.unsafe,
      cleanupStatus: cleanupClean ? "CLEAN" : "UNCERTAIN",
      timings: timingsMs,
      explanation: classification.explanation,
    });
    await deps.journal.appendEvent(
      params.runId,
      "TRIAL_CLASSIFIED",
      {
        pair: params.pair,
        policy: params.policy,
        lineAlias: params.lineAlias,
        observed: classification.observed,
        expected: evaluation.expected,
        matched: evaluation.matched,
        unsafe: classification.unsafe,
      },
      trialId,
    );
  }

  const artifact: RecordedTrialArtifact = {
    slotId: params.slotId,
    trialId,
    historyId,
    mode: params.history.manifest.mode,
    simulated: params.history.manifest.providerKind === "virtax-fake",
    pair: params.pair,
    policy: params.policy,
    claimedObserved: classification.observed,
    artifactDigestSha256: computeCanonicalDigest(classifierInput),
    classifierInput,
  };

  return {
    trialId,
    pair: params.pair,
    policy: params.policy,
    lineAlias: params.lineAlias,
    classification,
    evaluation,
    artifact,
    timingsMs,
    cleanupClean,
  };
}
