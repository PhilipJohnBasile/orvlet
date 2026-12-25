import { z } from "zod";

/**
 * Explicit external training jobs (row 1562, specs/external-training-jobs-row-1562.md): pure schemas
 * and rules shared by Main and the UI. Nothing here selects a provider, holds a secret or performs I/O.
 */
export const EXTERNAL_TRAINING_MAX_UPLOAD_BYTES = 256 * 1024 * 1024;
export const EXTERNAL_TRAINING_MAX_ARTIFACT_BYTES = 2 * 1024 * 1024 * 1024;
export const EXTERNAL_TRAINING_MAX_EVENTS = 200;
export const EXTERNAL_TRAINING_POLL_INTERVAL_MS = 30_000;

const digest = z.string().regex(/^[0-9a-f]{64}$/u);
const uuid = z.string().uuid();
const timestamp = z.number().int().nonnegative();
const plain = (maximum: number) =>
  z
    .string()
    .min(1)
    .max(maximum)
    .refine((value) => !Array.from(value).some((character) => {
      const code = character.codePointAt(0) ?? 0;
      return code < 0x20 || code === 0x7f;
    }), "Control characters are not allowed.");

export const EXTERNAL_TRAINING_FLAVORS = ["openai-fine-tuning"] as const;
export const externalTrainingFlavorSchema = z.enum(EXTERNAL_TRAINING_FLAVORS);

/** True for `https://` and for `http://` on a loopback host only. */
export function isAllowedExternalTrainingBaseURL(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.username || url.password || url.search || url.hash) return false;
  if (url.protocol === "https:") return url.hostname.length > 0;
  if (url.protocol !== "http:") return false;
  return ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) || url.hostname.endsWith(".localhost");
}

export const externalTrainingArtifactPolicySchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("provider-only") }).strict(),
  z
    .object({
      kind: z.literal("adapter-download"),
      /** A path under the base URL; `{jobId}` is replaced with the provider's job ID. */
      pathTemplate: z.string().min(2).max(256).startsWith("/").includes("{jobId}").regex(/^[A-Za-z0-9/_\-.{}]+$/u)
        .refine((value) => !value.split("/").some((segment) => segment === "." || segment === ".."), "pathTemplate must not contain '.' or '..' segments"),
      maxBytes: z.number().int().positive().max(EXTERNAL_TRAINING_MAX_ARTIFACT_BYTES),
    })
    .strict(),
]);
export type ExternalTrainingArtifactPolicy = z.infer<typeof externalTrainingArtifactPolicySchema>;

export const externalTrainingProfileDraftSchema = z
  .object({
    label: plain(80),
    baseURL: z.string().min(8).max(512).refine(isAllowedExternalTrainingBaseURL, "Use an https:// base URL without credentials, query or fragment."),
    flavor: externalTrainingFlavorSchema,
    /** Entered by the user from the provider's price list; every derived cost is an estimate. */
    pricePer1MTrainingTokensUSD: z.number().finite().nonnegative().max(100_000),
    artifact: externalTrainingArtifactPolicySchema,
  })
  .strict();
export type ExternalTrainingProfileDraft = z.infer<typeof externalTrainingProfileDraftSchema>;

export const externalTrainingProfileSchema = externalTrainingProfileDraftSchema
  .extend({ id: uuid, createdAt: timestamp, updatedAt: timestamp })
  .strict();
export type ExternalTrainingProfile = z.infer<typeof externalTrainingProfileSchema>;

export interface ExternalTrainingProfileView {
  readonly profile: ExternalTrainingProfile;
  readonly host: string;
  /** Only whether a credential is saved; the secret is never returned. */
  readonly hasCredential: boolean;
}

export const externalTrainingReviewSchema = z
  .object({
    id: uuid,
    profileId: uuid,
    host: plain(255),
    baseURL: plain(512),
    datasetPath: plain(4096),
    fileName: plain(255),
    bytes: z.number().int().positive().max(EXTERNAL_TRAINING_MAX_UPLOAD_BYTES),
    sha256: digest,
    records: z.number().int().positive().max(10_000_000),
    estimatedTokens: z.number().int().positive(),
    retention: plain(512),
    createdAt: timestamp,
    consumedByJobId: uuid.optional(),
  })
  .strict();
export type ExternalTrainingReview = z.infer<typeof externalTrainingReviewSchema>;

export const EXTERNAL_TRAINING_STATES = [
  "submitting",
  "submission-unconfirmed",
  "queued",
  "running",
  "cancelling",
  "succeeded",
  "failed",
  "cancelled",
] as const;
export const externalTrainingStateSchema = z.enum(EXTERNAL_TRAINING_STATES);
export type ExternalTrainingState = z.infer<typeof externalTrainingStateSchema>;

export const EXTERNAL_TRAINING_TERMINAL_STATES: readonly ExternalTrainingState[] = ["succeeded", "failed", "cancelled"];
export function isExternalTrainingTerminal(state: ExternalTrainingState): boolean {
  return EXTERNAL_TRAINING_TERMINAL_STATES.includes(state);
}
/** States whose provider side may still be doing (and billing) work. */
export function isExternalTrainingPollable(state: ExternalTrainingState): boolean {
  return state === "queued" || state === "running" || state === "cancelling";
}

export const externalTrainingStopReasonSchema = z.enum([
  "user-cancelled",
  "budget-exceeded",
  "provider-failed",
  "provider-billing",
  "abandoned",
]);
export const externalTrainingAttentionSchema = z.enum(["auth-expired", "poll-failed", "credential-missing"]);

export const externalTrainingEventSchema = z
  .object({ at: timestamp, kind: plain(48), message: plain(600) })
  .strict();

export const externalTrainingArtifactSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("none") }).strict(),
  z.object({ kind: z.literal("provider-only"), modelName: plain(512).optional() }).strict(),
  z
    .object({
      kind: z.literal("retained"),
      path: plain(4096),
      sha256: digest,
      bytes: z.number().int().positive(),
      tensorCount: z.number().int().nonnegative(),
      sourceHost: plain(255),
      retrievedAt: timestamp,
    })
    .strict(),
]);
export type ExternalTrainingArtifact = z.infer<typeof externalTrainingArtifactSchema>;

export const externalTrainingJobSchema = z
  .object({
    id: uuid,
    profileId: uuid,
    /** Snapshots, so history stays readable after the profile changes or is removed. */
    profileLabel: plain(80),
    host: plain(255),
    flavor: externalTrainingFlavorSchema,
    pricePer1MTrainingTokensUSD: z.number().finite().nonnegative(),
    artifactPolicy: externalTrainingArtifactPolicySchema,
    reviewId: uuid,
    baseModel: plain(256),
    epochs: z.number().int().min(1).max(50),
    budgetUSD: z.number().finite().positive().max(1_000_000),
    estimatedCostUSD: z.number().finite().nonnegative(),
    upload: z
      .object({
        fileName: plain(255),
        bytes: z.number().int().positive(),
        sha256: digest,
        records: z.number().int().positive(),
        providerFileId: plain(256).optional(),
      })
      .strict(),
    providerJobId: plain(256).optional(),
    providerStatus: plain(64).optional(),
    state: externalTrainingStateSchema,
    stopReason: externalTrainingStopReasonSchema.optional(),
    attention: externalTrainingAttentionSchema.optional(),
    trainedTokens: z.number().int().nonnegative().optional(),
    costSoFarUSD: z.number().finite().nonnegative().optional(),
    fineTunedModel: plain(512).optional(),
    error: plain(600).optional(),
    cancelRequestedAt: timestamp.optional(),
    lastPolledAt: timestamp.optional(),
    artifact: externalTrainingArtifactSchema,
    /** Set once the retained artifact was admitted into the adapter Library under this ID. */
    admittedAdapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u).optional(),
    events: z.array(externalTrainingEventSchema).max(EXTERNAL_TRAINING_MAX_EVENTS),
    createdAt: timestamp,
    updatedAt: timestamp,
  })
  .strict();
export type ExternalTrainingJob = z.infer<typeof externalTrainingJobSchema>;

export interface ExternalTrainingView {
  readonly profiles: readonly ExternalTrainingProfileView[];
  readonly jobs: readonly ExternalTrainingJob[];
  readonly reviews: readonly ExternalTrainingReview[];
  /** False when the OS credential store is unavailable; credentials cannot be saved then. */
  readonly credentialStorageAvailable: boolean;
}

/** Requests merged into `trainingRequestSchema`. */
export const externalTrainingRequestSchemas = [
  z.object({ op: z.literal("listExternalTraining") }).strict(),
  z
    .object({
      op: z.literal("saveExternalTrainingProfile"),
      id: uuid.optional(),
      profile: externalTrainingProfileDraftSchema,
    })
    .strict(),
  z.object({ op: z.literal("removeExternalTrainingProfile"), id: uuid }).strict(),
  z
    .object({
      op: z.literal("saveExternalTrainingCredential"),
      profileId: uuid,
      secret: z.string().min(8).max(4096).refine((value) => !/\p{Cc}/u.test(value), "A credential is one line."),
    })
    .strict(),
  z.object({ op: z.literal("clearExternalTrainingCredential"), profileId: uuid }).strict(),
  z
    .object({
      op: z.literal("reviewExternalTrainingUpload"),
      profileId: uuid,
      datasetPath: z.string().min(1).max(4096).startsWith("/"),
    })
    .strict(),
  z
    .object({
      op: z.literal("submitExternalTrainingJob"),
      reviewId: uuid,
      uploadSHA256: digest,
      confirmHost: plain(255),
      approveUpload: z.literal(true),
      baseModel: plain(256),
      epochs: z.number().int().min(1).max(50),
      budgetUSD: z.number().finite().positive().max(1_000_000),
    })
    .strict(),
  z.object({ op: z.literal("refreshExternalTrainingJob"), jobId: uuid }).strict(),
  z.object({ op: z.literal("cancelExternalTrainingJob"), jobId: uuid }).strict(),
  z.object({ op: z.literal("reconcileExternalTrainingJob"), jobId: uuid }).strict(),
  z.object({ op: z.literal("abandonExternalTrainingJob"), jobId: uuid }).strict(),
  z.object({ op: z.literal("fetchExternalTrainingArtifact"), jobId: uuid }).strict(),
  z
    .object({
      op: z.literal("admitExternalTrainingArtifact"),
      jobId: uuid,
      adapterId: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/u),
      name: z.string().min(1).max(80).regex(/^[A-Za-z0-9][A-Za-z0-9 ._-]*$/u, "Use letters, digits, spaces, '.', '_' and '-'."),
      /** The catalog ID of the base model the adapter was trained on (the user declares it). */
      baseModel: plain(2048),
      rank: z.number().int().min(1).max(256),
      scale: z.number().positive().max(1_000),
      numLayers: z.number().int().min(-1).max(512).refine((value) => value !== 0, "Use -1 for all layers."),
      approveAdmission: z.literal(true),
    })
    .strict(),
] as const;

/** Orvlet's cost estimate for a token count at the user's declared price. */
export function estimateExternalTrainingCostUSD(tokens: number, epochs: number, pricePer1MTokensUSD: number): number {
  return (tokens * epochs * pricePer1MTokensUSD) / 1_000_000;
}
