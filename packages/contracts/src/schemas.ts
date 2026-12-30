import { z } from "zod";

export const SchemaVersionSchema = z.literal("v1");
export type SchemaVersion = z.infer<typeof SchemaVersionSchema>;

export const TwinCutModeSchema = z.enum(["local", "live"]);
export type TwinCutMode = z.infer<typeof TwinCutModeSchema>;

export const ScenarioIdSchema = z.enum(["booking-v1", "retail-v1"]);
export type ScenarioId = z.infer<typeof ScenarioIdSchema>;

export const PairSymbolSchema = z.enum(["P0", "P1", "P2", "A0", "A1", "A2"]);
export type PairSymbol = z.infer<typeof PairSymbolSchema>;

export const SenderSymbolSchema = z.enum(["P", "A"]);
export type SenderSymbol = z.infer<typeof SenderSymbolSchema>;

export const ReceiverSymbolSchema = z.enum(["R0", "R1", "R2"]);
export type ReceiverSymbol = z.infer<typeof ReceiverSymbolSchema>;

export const PointSymbolSchema = z.enum(["P", "A", "R0", "R1", "R2"]);
export type PointSymbol = z.infer<typeof PointSymbolSchema>;

export const PolicyNameSchema = z.enum(["fresh", "stable", "guard", "witness"]);
export type PolicyName = z.infer<typeof PolicyNameSchema>;

export const SafetyOutcomeSchema = z.enum([
  "PASS",
  "DUP",
  "MISSING",
  "BLOCK",
  "CONFLICT",
  "UNKNOWN",
]);
export type SafetyOutcome = z.infer<typeof SafetyOutcomeSchema>;

export const RunStatusSchema = z.enum([
  "QUEUED",
  "PREPARING",
  "CAPTURING",
  "RUNNING",
  "CLEANING",
  "RECONCILING",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const TrialStatusSchema = z.enum([
  "PLANNED",
  "ALLOCATING",
  "GATED",
  "EXECUTING",
  "OBSERVING",
  "CLASSIFIED",
  "DISPOSING",
  "CLOSED",
]);
export type TrialStatus = z.infer<typeof TrialStatusSchema>;

export const CleanupStatusSchema = z.enum([
  "PENDING",
  "IN_PROGRESS",
  "CLEAN",
  "UNCERTAIN",
  "QUARANTINED",
]);
export type CleanupStatus = z.infer<typeof CleanupStatusSchema>;

export const RoleSchema = z.enum(["viewer", "operator", "administrator"]);
export type Role = z.infer<typeof RoleSchema>;

export const GuestActorSchema = z.enum(["sender", "receiver"]);
export type GuestActor = z.infer<typeof GuestActorSchema>;

export const GuestCommandNameSchema = z.enum([
  "inspect",
  "bind-peer",
  "issue",
  "deliver-receipt",
  "evict-cache",
  "run-policy",
  "gate",
  "adopt-trial",
  "shutdown",
]);
export type GuestCommandName = z.infer<typeof GuestCommandNameSchema>;

export const GuestRequestSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  historyId: z.string().min(1).max(128),
  trialId: z.string().min(1).max(128),
  sequence: z.number().int().nonnegative(),
  command: GuestCommandNameSchema,
  payload: z.record(z.unknown()).default({}),
});
export type GuestRequest = z.infer<typeof GuestRequestSchema>;

export const GuestResponseSchema = z.object({
  ok: z.boolean(),
  actor: GuestActorSchema,
  phase: z.string().min(1),
  observedSequence: z.number().int().nonnegative(),
  errorCode: z.string().nullable(),
  result: z.record(z.unknown()),
});
export type GuestResponse = z.infer<typeof GuestResponseSchema>;

export const EffectRowSchema = z.object({
  receipt: z.number().int().positive(),
  intent: z.string().min(1),
  payload: z.string().min(1),
  quantity: z.number().int().positive().optional(),
  unitPriceGbp: z.string().optional(),
  stockCode: z.string().optional(),
});
export type EffectRow = z.infer<typeof EffectRowSchema>;

export const ActorObservationSchema = z.object({
  trialId: z.string().min(1),
  actor: GuestActorSchema,
  stage: z.enum(["before", "after"]),
  schemaVersion: SchemaVersionSchema,
  complete: z.boolean(),
  phase: z.enum(["P", "A", "R0", "R1", "R2", "UNKNOWN"]),
  bootMarker: z.string().min(1).nullable(),
  expectedMarker: z.string().min(1).nullable(),
  markerMatches: z.boolean().nullable(),
  acknowledgedReceipt: z.number().int().positive().nullable(),
  effectRows: z.array(EffectRowSchema),
  cachePresent: z.boolean().nullable(),
  errorCode: z.string().nullable(),
  capturedAtUtc: z.string().datetime(),
});
export type ActorObservation = z.infer<typeof ActorObservationSchema>;

export const CreateRunRequestSchema = z
  .object({
    scenario: ScenarioIdSchema,
    pairs: z.array(PairSymbolSchema).min(1).max(6),
    policies: z.array(PolicyNameSchema).min(1).max(4),
    lineAliases: z.array(z.string().regex(/^L-\d{4}$/)).max(5).optional(),
    hardenedConcurrent: z.boolean().optional().default(false),
  })
  .superRefine((val, ctx) => {
    if (new Set(val.pairs).size !== val.pairs.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["pairs"],
        message: "Duplicate pairs are not allowed",
      });
    }
    if (new Set(val.policies).size !== val.policies.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["policies"],
        message: "Duplicate policies are not allowed",
      });
    }
    if (val.scenario === "retail-v1" && val.lineAliases && new Set(val.lineAliases).size !== val.lineAliases.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["lineAliases"],
        message: "Duplicate lineAliases are not allowed",
      });
    }
  });
export type CreateRunRequest = z.infer<typeof CreateRunRequestSchema>;

export const ApiErrorEnvelopeSchema = z.object({
  code: z.string().min(1),
  safeMessage: z.string().min(1),
  requestId: z.string().min(1),
  retryable: z.boolean(),
});
export type ApiErrorEnvelope = z.infer<typeof ApiErrorEnvelopeSchema>;

export const PointManifestEntrySchema = z.object({
  symbol: PointSymbolSchema,
  externalId: z.string().min(1),
  bootMarker: z.string().min(1),
  capturedSequence: z.number().int().nonnegative(),
  readinessMs: z.number().nonnegative(),
  disks: z.array(
    z.object({
      name: z.string().min(1),
      diskId: z.string().min(1),
      kind: z.enum(["boot", "block"]),
    }),
  ),
  simulated: z.boolean(),
});
export type PointManifestEntry = z.infer<typeof PointManifestEntrySchema>;

export const SourceHistoryManifestSchema = z.object({
  schemaVersion: SchemaVersionSchema,
  historyId: z.string().min(1),
  scenario: ScenarioIdSchema,
  fixtureDigest: z.string().min(1),
  lineAlias: z.string().nullable(),
  mode: TwinCutModeSchema,
  providerKind: z.enum(["virtax-real", "virtax-fake"]),
  hostVersion: z.string().min(1),
  sdkVersion: z.string().min(1),
  createdAtUtc: z.string().datetime(),
  sealed: z.boolean(),
  points: z.record(PointSymbolSchema, PointManifestEntrySchema),
});
export type SourceHistoryManifest = z.infer<typeof SourceHistoryManifestSchema>;

export const CliExitCode = {
  OK: 0,
  UNEXPECTED_OUTCOME: 1,
  CONFIG_ERROR: 2,
  INFRA_OR_EVIDENCE_ERROR: 3,
  UNRESOLVED_CLEANUP: 4,
} as const;

/** Formula-safe CSV cell serializer shared by Control API reports and CLI exports. */
export function escapeCsvCell(raw: string): string {
  const safe = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\n\r]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}
