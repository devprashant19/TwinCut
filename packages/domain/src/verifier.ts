import crypto from "node:crypto";
import type { PairSymbol, PolicyName, SafetyOutcome, TwinCutMode } from "@twincut/contracts";
import { classifyTrial, type ClassifierInput } from "./oracle.js";

export interface RecordedTrialArtifact {
  slotId: string;
  trialId: string;
  historyId: string;
  mode: TwinCutMode;
  simulated: boolean;
  pair: PairSymbol;
  policy: PolicyName;
  claimedObserved: SafetyOutcome;
  artifactDigestSha256: string;
  classifierInput: ClassifierInput;
}

export interface OfflineVerificationReport {
  ok: boolean;
  errors: string[];
  totalSlots: number;
  verifiedCount: number;
  unsafeCount: number;
  counts: Record<SafetyOutcome, number>;
}

export function computeCanonicalDigest(input: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(input), "utf8").digest("hex");
}

/**
 * Independent offline verifier per EVALUATION.md.
 * Re-derives every outcome directly from pre/post observations without consulting expected.json.
 */
export function verifyRecordedArtifacts(
  scheduledSlotIds: readonly string[],
  artifacts: readonly RecordedTrialArtifact[],
  options: { requireLive?: boolean } = {},
): OfflineVerificationReport {
  const errors: string[] = [];
  const counts: Record<SafetyOutcome, number> = {
    PASS: 0,
    DUP: 0,
    MISSING: 0,
    BLOCK: 0,
    CONFLICT: 0,
    UNKNOWN: 0,
  };

  const seenTrialIds = new Set<string>();
  const seenSlots = new Set<string>();
  const plannedSlots = new Set(scheduledSlotIds);
  let verifiedCount = 0;
  let unsafeCount = 0;

  for (const art of artifacts) {
    if (seenTrialIds.has(art.trialId)) {
      errors.push(`Duplicate trialId detected: ${art.trialId}`);
    }
    seenTrialIds.add(art.trialId);
    if (!plannedSlots.has(art.slotId)) {
      errors.push(`Unscheduled slot: ${art.slotId}`);
    } else if (seenSlots.has(art.slotId)) {
      errors.push(`Slot ${art.slotId} has more than one artifact`);
    }
    seenSlots.add(art.slotId);

    if (art.policy !== art.classifierInput.policy) {
      errors.push(`Policy label disagrees with recorded evidence on slot ${art.slotId}`);
    }

    if (options.requireLive && (art.mode !== "live" || art.simulated)) {
      errors.push(`Slot ${art.slotId} is simulated or non-live when live mode is required`);
    }

    const expectedDigest = computeCanonicalDigest(art.classifierInput);
    if (expectedDigest !== art.artifactDigestSha256) {
      errors.push(`Digest mismatch on slot ${art.slotId} (trial ${art.trialId})`);
    }

    const sBeforeHist = art.classifierInput.beforeSender?.trialId;
    const sAfterHist = art.classifierInput.afterSender?.trialId;
    if (sBeforeHist !== art.trialId || sAfterHist !== art.trialId) {
      errors.push(`Mismatched observation trialId on slot ${art.slotId}`);
    }

    const derived = classifyTrial(art.classifierInput);
    counts[derived.observed] += 1;
    if (derived.unsafe) unsafeCount += 1;

    if (derived.observed !== art.claimedObserved) {
      errors.push(
        `Outcome mismatch on slot ${art.slotId}: claimed=${art.claimedObserved}, independent=${derived.observed}`,
      );
    } else if (derived.evidenceComplete) {
      verifiedCount += 1;
    } else {
      errors.push(`Incomplete evidence on slot ${art.slotId}`);
    }
  }

  for (const slot of scheduledSlotIds) {
    if (!seenSlots.has(slot)) {
      errors.push(`Missing scheduled slot: ${slot}`);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    totalSlots: scheduledSlotIds.length,
    verifiedCount,
    unsafeCount,
    counts,
  };
}
