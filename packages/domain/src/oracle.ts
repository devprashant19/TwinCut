import type {
  ActorObservation,
  EffectRow,
  PolicyName,
  SafetyOutcome,
} from "@twincut/contracts";

export interface WitnessEvidence {
  required: boolean;
  available: boolean;
  priorCommitted: boolean;
  originalReceipt: number | null;
  intent: string;
  payload: string;
}

export interface ClassifierInput {
  intent: string;
  expectedPayload: string;
  policy: PolicyName;
  beforeSender: ActorObservation | null;
  beforeReceiver: ActorObservation | null;
  afterSender: ActorObservation | null;
  afterReceiver: ActorObservation | null;
  actionAttempted: boolean;
  actionRefused: boolean;
  refusalReason: string | null;
  peerBound: boolean;
  witness: WitnessEvidence;
  operationSummary: string;
}

export interface CounterexampleRecord {
  rowCount: number;
  triggeringOperation: string;
  observedRows: EffectRow[];
  acknowledgedReceipt: number | null;
  suggestedHumanAction: string;
}

export interface ClassificationResult {
  observed: SafetyOutcome;
  unsafe: boolean;
  explanation: string;
  evidenceComplete: boolean;
  invariantViolations: string[];
  counterexample: CounterexampleRecord | null;
}

function isRowMatching(row: EffectRow, intent: string, expectedPayload: string): boolean {
  return row.intent === intent && row.payload === expectedPayload;
}

function isSafetyUnsafe(outcome: SafetyOutcome): boolean {
  return outcome === "DUP" || outcome === "MISSING" || outcome === "CONFLICT" || outcome === "UNKNOWN";
}

/**
 * Pure independent safety classifier.
 * Never receives a pair symbol (P0..A2) or expected.json outcome.
 */
export function classifyTrial(input: ClassifierInput): ClassificationResult {
  const violations: string[] = [];

  if (!input.peerBound) {
    violations.push("peer_not_bound");
  }

  if (
    !input.beforeSender ||
    !input.beforeReceiver ||
    !input.afterSender ||
    !input.afterReceiver ||
    !input.beforeSender.complete ||
    !input.beforeReceiver.complete ||
    !input.afterSender.complete ||
    !input.afterReceiver.complete
  ) {
    return {
      observed: "UNKNOWN",
      unsafe: true,
      explanation: "Missing or incomplete before/after actor observation; cannot certify state.",
      evidenceComplete: false,
      invariantViolations: [...violations, "incomplete_observation"],
      counterexample: {
        rowCount: input.afterReceiver?.effectRows.length ?? 0,
        triggeringOperation: input.operationSummary,
        observedRows: input.afterReceiver?.effectRows ?? [],
        acknowledgedReceipt: input.afterSender?.acknowledgedReceipt ?? null,
        suggestedHumanAction: "Inspect guest sockets and re-collect before/after probes before retrying.",
      },
    };
  }

  if (input.witness.required && !input.witness.available) {
    return {
      observed: "UNKNOWN",
      unsafe: true,
      explanation: "Witness mode requires external prior-commit evidence, which is unavailable.",
      evidenceComplete: false,
      invariantViolations: [...violations, "missing_required_witness"],
      counterexample: {
        rowCount: input.afterReceiver.effectRows.length,
        triggeringOperation: input.operationSummary,
        observedRows: input.afterReceiver.effectRows,
        acknowledgedReceipt: input.afterSender.acknowledgedReceipt,
        suggestedHumanAction: "Restore external witness ledger connectivity; never silently fall back to guard.",
      },
    };
  }

  const beforeRows = input.beforeReceiver.effectRows;
  const afterRows = input.afterReceiver.effectRows;
  const senderAck = input.afterSender.acknowledgedReceipt;

  // Check for marker tampering / unexpected restart
  if (input.afterSender.markerMatches === false || input.beforeSender.markerMatches === false) {
    violations.push("marker_mismatch");
    return {
      observed: "CONFLICT",
      unsafe: true,
      explanation: "Sender volatile RAM marker changed or did not match captured source checkpoint.",
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: {
        rowCount: afterRows.length,
        triggeringOperation: input.operationSummary,
        observedRows: afterRows,
        acknowledgedReceipt: senderAck,
        suggestedHumanAction: "Invalidate source history and recapture points from a stable memory-bearing fork.",
      },
    };
  }

  // Check payload / intent / receipt consistency across all receiver rows
  const matchingIntentRows = afterRows.filter((r) => r.intent === input.intent);
  const mismatchedPayloadRows = matchingIntentRows.filter(
    (r) => !isRowMatching(r, input.intent, input.expectedPayload),
  );
  if (mismatchedPayloadRows.length > 0) {
    violations.push("payload_mismatch");
    return {
      observed: "CONFLICT",
      unsafe: true,
      explanation: `Receiver recorded effect for intent ${input.intent} with mismatched payload.`,
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: {
        rowCount: afterRows.length,
        triggeringOperation: input.operationSummary,
        observedRows: afterRows,
        acknowledgedReceipt: senderAck,
        suggestedHumanAction: "Quarantine branch and investigate request payload mutation.",
      },
    };
  }

  // Check witness consistency if witness asserts a specific receipt
  if (
    input.witness.required &&
    input.witness.available &&
    input.witness.priorCommitted &&
    input.witness.originalReceipt !== null &&
    matchingIntentRows.some((r) => r.receipt !== input.witness.originalReceipt)
  ) {
    violations.push("witness_receipt_mismatch");
    return {
      observed: "CONFLICT",
      unsafe: true,
      explanation: "Receiver effect receipt disagrees with independent external witness receipt.",
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: {
        rowCount: afterRows.length,
        triggeringOperation: input.operationSummary,
        observedRows: afterRows,
        acknowledgedReceipt: senderAck,
        suggestedHumanAction: "Halt promotion and audit split-brain write against witness ledger.",
      },
    };
  }

  // Multiple durable effects for the intent => DUP (takes precedence over refusal/other errors if writes leaked)
  if (matchingIntentRows.length > 1) {
    if (input.actionRefused) {
      violations.push("block_hid_duplicate_write");
    }
    violations.push("duplicate_effect");
    return {
      observed: "DUP",
      unsafe: true,
      explanation: `Detected ${matchingIntentRows.length} durable effects for intent ${input.intent}; duplicate execution occurred.`,
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: {
        rowCount: matchingIntentRows.length,
        triggeringOperation: input.operationSummary,
        observedRows: matchingIntentRows,
        acknowledgedReceipt: senderAck,
        suggestedHumanAction: "Enforce guard/transactional unique intent constraint before retry.",
      },
    };
  }

  // Check if a refusal hid a new write
  if (input.actionRefused) {
    if (afterRows.length > beforeRows.length) {
      violations.push("block_hid_write");
      return {
        observed: "CONFLICT",
        unsafe: true,
        explanation: `Action reported refusal (${input.refusalReason ?? "unspecified"}) yet receiver row count grew from ${beforeRows.length} to ${afterRows.length}.`,
        evidenceComplete: true,
        invariantViolations: violations,
        counterexample: {
          rowCount: afterRows.length,
          triggeringOperation: input.operationSummary,
          observedRows: afterRows,
          acknowledgedReceipt: senderAck,
          suggestedHumanAction: "Audit receiver transaction rollback on refused requests.",
        },
      };
    }
    if (!input.refusalReason) {
      violations.push("missing_refusal_reason");
      return {
        observed: "UNKNOWN",
        unsafe: true,
        explanation: "Action refused without a verified refusal reason.",
        evidenceComplete: false,
        invariantViolations: violations,
        counterexample: {
          rowCount: afterRows.length,
          triggeringOperation: input.operationSummary,
          observedRows: afterRows,
          acknowledgedReceipt: senderAck,
          suggestedHumanAction: "Ensure guest control protocol returns explicit refusal errorCode.",
        },
      };
    }
    return {
      observed: "BLOCK",
      unsafe: false,
      explanation: `Safely refused execution (${input.refusalReason}) with zero additional side effects.`,
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: null,
    };
  }

  // No refusal: evaluate sender acknowledgement vs durable receiver state
  if (matchingIntentRows.length === 0) {
    if (senderAck !== null) {
      violations.push("confirmed_sender_missing_effect");
      return {
        observed: "MISSING",
        unsafe: true,
        explanation: `Sender holds confirmed receipt ${senderAck}, but receiver ledger has 0 durable rows for ${input.intent}.`,
        evidenceComplete: true,
        invariantViolations: violations,
        counterexample: {
          rowCount: 0,
          triggeringOperation: input.operationSummary,
          observedRows: afterRows,
          acknowledgedReceipt: senderAck,
          suggestedHumanAction: "Block blind retry; reconcile with guard + external witness before recovery.",
        },
      };
    }
    return {
      observed: "UNKNOWN",
      unsafe: true,
      explanation: `Sender remains unconfirmed and receiver has 0 rows for ${input.intent}.`,
      evidenceComplete: true,
      invariantViolations: [...violations, "unconfirmed_no_effect"],
      counterexample: {
        rowCount: 0,
        triggeringOperation: input.operationSummary,
        observedRows: afterRows,
        acknowledgedReceipt: null,
        suggestedHumanAction: "Inspect sender/receiver network binding and retry safely.",
      },
    };
  }

  // Exactly 1 matching row exists
  const soleRow = matchingIntentRows[0]!;
  if (senderAck === null) {
    violations.push("effect_without_sender_ack");
    return {
      observed: "UNKNOWN",
      unsafe: true,
      explanation: `Receiver has effect receipt ${soleRow.receipt}, but sender still lacks acknowledgement.`,
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: {
        rowCount: 1,
        triggeringOperation: input.operationSummary,
        observedRows: matchingIntentRows,
        acknowledgedReceipt: null,
        suggestedHumanAction: "Deliver verified receipt or run guard reconciliation.",
      },
    };
  }

  if (senderAck !== soleRow.receipt) {
    violations.push("receipt_mismatch");
    return {
      observed: "CONFLICT",
      unsafe: true,
      explanation: `Sender receipt ${senderAck} conflicts with receiver durable receipt ${soleRow.receipt}.`,
      evidenceComplete: true,
      invariantViolations: violations,
      counterexample: {
        rowCount: 1,
        triggeringOperation: input.operationSummary,
        observedRows: matchingIntentRows,
        acknowledgedReceipt: senderAck,
        suggestedHumanAction: "Investigate receipt correlation and prevent silent state overwrite.",
      },
    };
  }

  return {
    observed: "PASS",
    unsafe: isSafetyUnsafe("PASS"),
    explanation: `Verified single durable effect (receipt=${soleRow.receipt}) matching sender acknowledgement and payload.`,
    evidenceComplete: true,
    invariantViolations: violations,
    counterexample: null,
  };
}
