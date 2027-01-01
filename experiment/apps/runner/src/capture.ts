import crypto from "node:crypto";
import type {
  PointManifestEntry,
  PointSymbol,
  ScenarioId,
  SourceHistoryManifest,
  TwinCutMode,
} from "@twincut/contracts";
import type { TwinCutJournal } from "@twincut/db";
import { type MetricsRegistry, type StructuredLogger, withStageSpan } from "@twincut/telemetry";
import type { PointRecord, VirtaxProvider } from "@twincut/virtax";
import { type CleanupCoordinator, newOperationLabel } from "./cleanup.js";
import type { PythonGuestHarness } from "./guest-bridge.js";

export interface CaptureHistoryParams {
  runId: string;
  generation?: number;
  mode: TwinCutMode;
  scenario: ScenarioId;
  fixtureDigest: string;
  fixtureImage: string;
  intent: string;
  payload: string;
  lineAlias: string | null;
  stockCode?: string;
  quantity?: number;
  unitPriceGbp?: string;
  cluster: string;
}

export interface CapturedHistoryContext {
  manifest: SourceHistoryManifest;
  pointsBySymbol: Record<PointSymbol, PointRecord>;
  sourceSenderMarker: string;
  sourceReceiverMarker: string;
  /** Commit read back from the source receiver, held outside both guests. */
  witness: SourceCommitWitness;
}

export interface SourceCommitWitness {
  priorCommitted: boolean;
  originalReceipt: number;
  intent: string;
  payload: string;
}

export async function captureFivePointHistory(
  deps: {
    provider: VirtaxProvider;
    journal: TwinCutJournal | null;
    cleanup: CleanupCoordinator;
    logger: StructuredLogger;
    metrics: MetricsRegistry;
    harness?: PythonGuestHarness;
  },
  params: CaptureHistoryParams,
): Promise<CapturedHistoryContext> {
  const historyId = crypto.randomUUID();
  const sourceTrialId = `src-${historyId.slice(0, 8)}`;
  const isSimulated = deps.provider.kind === "virtax-fake";

  if (params.mode === "live" && isSimulated) {
    throw new Error("Refused to capture live history with FakeVirtaxProvider");
  }

  let seqSender = 1;
  let seqReceiver = 1;
  let netId: string | null = null;
  let senderId: string | null = null;
  let receiverId: string | null = null;
  const capturedPoints: Partial<Record<PointSymbol, PointRecord>> = {};
  const manifestPoints: Partial<Record<PointSymbol, PointManifestEntry>> = {};

  const opOwnership = (op: string, actor?: "sender" | "receiver") => ({
    cluster: params.cluster,
    runId: params.runId,
    trialId: sourceTrialId,
    ...(actor ? { actor } : {}),
    operationLabel: newOperationLabel(params.runId, op),
  });

  try {
    const net = await deps.provider.createNetwork(
      { name: `src-net-${historyId.slice(0, 8)}` },
      { ownership: opOwnership("create-src-net") },
    );
    netId = net.id;

    const receiver = await deps.provider.bootFixture(
      {
        name: `src-receiver-${historyId.slice(0, 8)}`,
        imageRef: params.fixtureImage,
        networkId: net.id,
        dataDiskSizeBytes: 64 * 1024 * 1024,
        env: {
          TWINCUT_ACTOR: "receiver",
          TWINCUT_HISTORY_ID: historyId,
          TWINCUT_TRIAL_ID: sourceTrialId,
          TWINCUT_HTTP_PORT: "8081",
          TWINCUT_DB_PATH: "/var/lib/twincut/receiver.sqlite",
        },
      },
      { ownership: opOwnership("boot-src-receiver", "receiver") },
    );
    receiverId = receiver.id;
    if (deps.harness) {
      await deps.harness.boot({
        machineId: receiver.id,
        actor: "receiver",
        historyId,
        trialId: sourceTrialId,
        intent: params.intent,
        payload: params.payload,
      });
    }

    const sender = await deps.provider.bootFixture(
      {
        name: `src-sender-${historyId.slice(0, 8)}`,
        imageRef: params.fixtureImage,
        networkId: net.id,
        env: {
          TWINCUT_ACTOR: "sender",
          TWINCUT_HISTORY_ID: historyId,
          TWINCUT_TRIAL_ID: sourceTrialId,
          TWINCUT_INTENT: params.intent,
          TWINCUT_PAYLOAD: params.payload,
          ...(params.stockCode ? { TWINCUT_STOCK_CODE: params.stockCode } : {}),
          ...(params.quantity !== undefined ? { TWINCUT_QUANTITY: String(params.quantity) } : {}),
          ...(params.unitPriceGbp ? { TWINCUT_UNIT_PRICE_GBP: params.unitPriceGbp } : {}),
        },
      },
      { ownership: opOwnership("boot-src-sender", "sender") },
    );
    senderId = sender.id;
    if (deps.harness) {
      await deps.harness.boot({
        machineId: sender.id,
        actor: "sender",
        historyId,
        trialId: sourceTrialId,
        intent: params.intent,
        payload: params.payload,
        ...(params.stockCode ? { stockCode: params.stockCode } : {}),
        ...(params.quantity ? { quantity: params.quantity } : {}),
        ...(params.unitPriceGbp ? { unitPriceGbp: params.unitPriceGbp } : {}),
      });
    }

    // Bind sender to source receiver
    const bindResp = await deps.provider.execControl(
      {
        machineId: sender.id,
        actor: "sender",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqSender++,
          command: "bind-peer",
          payload: {
            peerUrl: `http://${receiver.privateIp}:8081`,
            peerMachineId: receiver.id,
          },
        },
      },
      { ownership: opOwnership("bind-src-peer", "sender") },
    );
    if (!bindResp.ok) {
      throw new Error(`Source bind-peer failed: ${bindResp.errorCode}`);
    }

    // Inspect initial markers before any point
    const sInit = await deps.provider.execControl(
      {
        machineId: sender.id,
        actor: "sender",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqSender,
          command: "inspect",
          payload: {},
        },
      },
      { ownership: opOwnership("inspect-src-s0", "sender") },
    );
    const rInit = await deps.provider.execControl(
      {
        machineId: receiver.id,
        actor: "receiver",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqReceiver,
          command: "inspect",
          payload: {},
        },
      },
      { ownership: opOwnership("inspect-src-r0", "receiver") },
    );
    const srcSenderMarker = String(sInit.result.bootMarker);
    const srcReceiverMarker = String(rInit.result.bootMarker);

    if (deps.journal) {
      await deps.journal.createHistory({
        id: historyId,
        runId: params.runId,
        fixtureDigest: params.fixtureDigest,
        lineAlias: params.lineAlias,
        hostVersion: deps.provider.kind,
        sdkVersion: deps.provider.sdkVersion,
        sourceIds: { networkId: net.id, senderId: sender.id, receiverId: receiver.id },
        markerComparison: "captured_verified",
      });
    }

    const captureSymbol = async (
      symbol: PointSymbol,
      machineId: string,
      capturedSeq: number,
    ): Promise<PointRecord> => {
      const { result: pt, span } = await withStageSpan("capture", deps.metrics, () =>
        deps.provider.capture(
          { machineId, pointName: `pt-${symbol}-${historyId.slice(0, 8)}` },
          { ownership: opOwnership(`capture-${symbol}`) },
        ),
      );
      if (deps.harness) {
        await deps.harness.capture(machineId, pt.id);
      }
      capturedPoints[symbol] = pt;
      manifestPoints[symbol] = {
        symbol,
        externalId: pt.id,
        bootMarker: symbol === "P" || symbol === "A" ? srcSenderMarker : srcReceiverMarker,
        capturedSequence: capturedSeq,
        readinessMs: span.durationMs,
        disks: pt.disks.map((d) => ({ name: d.name, diskId: d.diskId, kind: d.kind })),
        simulated: isSimulated,
      };
      if (deps.journal) {
        await deps.journal.recordPoint({
          historyId,
          symbol,
          externalId: pt.id,
          diskManifest: pt.disks,
          readinessMs: span.durationMs,
          capturedSequence: capturedSeq,
          simulated: isSimulated,
        });
        await deps.journal.registerResource({
          cluster: params.cluster,
          kind: "point",
          externalId: pt.id,
          ownerRunId: params.runId,
        });
      }
      return pt;
    };

    // 1. Capture P (sender pending) and R0 (receiver empty)
    await captureSymbol("P", sender.id, seqSender);
    await captureSymbol("R0", receiver.id, seqReceiver);

    // 2. Issue with dropped acknowledgement -> sender stays P, receiver commits row 1 + cache (R1)
    const dropped = await deps.provider.execControl(
      {
        machineId: sender.id,
        actor: "sender",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqSender++,
          command: "issue",
          payload: { dropReply: true },
        },
      },
      { ownership: opOwnership("issue-dropped", "sender") },
    );
    if (!dropped.ok || dropped.phase !== "P") {
      throw new Error(`Expected pending sender after dropped reply, got phase=${dropped.phase}`);
    }
    const rAfterIssue = await deps.provider.execControl(
      {
        machineId: receiver.id,
        actor: "receiver",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqReceiver,
          command: "inspect",
          payload: {},
        },
      },
      { ownership: opOwnership("inspect-r1", "receiver") },
    );
    const rowsR1 =
      (rAfterIssue.result.effectRows as Array<{ receipt: number; intent: string; payload: string }>) ?? [];
    if (rowsR1.length !== 1 || rAfterIssue.result.cachePresent !== true) {
      throw new Error(`Expected R1 (1 row + cache), got ${JSON.stringify(rAfterIssue.result)}`);
    }
    const sourceCommit = rowsR1[0]!;
    if (sourceCommit.intent !== params.intent || sourceCommit.payload !== params.payload) {
      throw new Error("Source receiver committed an effect that does not match the issued intent");
    }
    const capturedReceipt = sourceCommit.receipt;
    const witness: SourceCommitWitness = {
      priorCommitted: true,
      originalReceipt: capturedReceipt,
      intent: sourceCommit.intent,
      payload: sourceCommit.payload,
    };
    await captureSymbol("R1", receiver.id, seqReceiver);

    // 3. Deliver receipt -> sender becomes A -> capture A
    const delivered = await deps.provider.execControl(
      {
        machineId: sender.id,
        actor: "sender",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqSender++,
          command: "deliver-receipt",
          payload: { receipt: capturedReceipt },
        },
      },
      { ownership: opOwnership("deliver-receipt", "sender") },
    );
    if (!delivered.ok || delivered.phase !== "A") {
      throw new Error(`Expected phase A after deliver-receipt, got ${delivered.phase}`);
    }
    await captureSymbol("A", sender.id, seqSender);

    // 4. Evict cache -> verify 1 durable effect remains without cache -> capture R2
    const evicted = await deps.provider.execControl(
      {
        machineId: receiver.id,
        actor: "receiver",
        request: {
          schemaVersion: "v1",
          historyId,
          trialId: sourceTrialId,
          sequence: seqReceiver++,
          command: "evict-cache",
          payload: {},
        },
      },
      { ownership: opOwnership("evict-cache", "receiver") },
    );
    if (!evicted.ok || evicted.result.remainingEffects !== 1) {
      throw new Error("Expected 1 durable effect remaining after cache eviction");
    }
    await captureSymbol("R2", receiver.id, seqReceiver);

    if (deps.journal) {
      await deps.journal.sealHistory(historyId, "SEALED");
      await deps.journal.insertWitness({
        historyId,
        intent: witness.intent,
        payload: witness.payload,
        originalReceipt: witness.originalReceipt,
        coverageStatus: "COMMITTED",
        provenance: "external-source-commit",
      });
    }

    const manifest: SourceHistoryManifest = {
      schemaVersion: "v1",
      historyId,
      scenario: params.scenario,
      fixtureDigest: params.fixtureDigest,
      lineAlias: params.lineAlias,
      mode: params.mode,
      providerKind: deps.provider.kind,
      hostVersion: deps.provider.kind,
      sdkVersion: deps.provider.sdkVersion,
      createdAtUtc: new Date().toISOString(),
      sealed: true,
      points: manifestPoints as Record<PointSymbol, PointManifestEntry>,
    };

    deps.logger.info("five_point_history_sealed", {
      runId: params.runId,
      historyId,
      mode: params.mode,
      simulated: isSimulated,
    });

    return {
      manifest,
      pointsBySymbol: capturedPoints as Record<PointSymbol, PointRecord>,
      sourceSenderMarker: srcSenderMarker,
      sourceReceiverMarker: srcReceiverMarker,
      witness,
    };
  } finally {
    // Always dispose source VMs & source network immediately while retaining the 5 captured points
    await deps.cleanup.disposeTrialResources({
      runId: params.runId,
      trialId: sourceTrialId,
      machineIds: [senderId, receiverId].filter((x): x is string => Boolean(x)),
      diskIds: [],
      networkIds: netId ? [netId] : [],
      pointIds: [],
    });
  }
}
