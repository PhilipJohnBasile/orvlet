/**
 * In-app lifecycle for model acceleration components (specs/acceleration-component-provenance-row3250.md).
 * Pure types, strict Zod schemas, and target-model compatibility logic.
 * Electron Main owns persistence, consent receipts, staging, verification, and removal; nothing here performs I/O.
 */
import { z } from "zod";
import {
  ACCELERATION_COMPONENT_CATALOG,
  ACCELERATION_COMPONENT_IDS,
  accelerationComponentChannelSchema,
  accelerationComponentIdSchema,
  accelerationComponentSelectionFieldSchema,
  accelerationComponentStorageSchema,
  accelerationComponentTermsScopeSchema,
  findAccelerationComponentCatalogEntry,
  type AccelerationComponentCatalogEntry,
  type AccelerationComponentChannel,
  type AccelerationComponentCompanionTerms,
  type AccelerationComponentId,
  type AccelerationComponentRelease,
  type AccelerationComponentSelectionField,
  type AccelerationComponentStorage,
  type AccelerationComponentTermsScope,
} from "./acceleration-component-catalog.js";
export {
  ACCELERATION_COMPONENT_CATALOG,
  ACCELERATION_COMPONENT_IDS,
  accelerationComponentChannelSchema,
  accelerationComponentIdSchema,
  accelerationComponentSelectionFieldSchema,
  accelerationComponentStorageSchema,
  accelerationComponentTermsScopeSchema,
  findAccelerationComponentCatalogEntry,
  type AccelerationComponentCatalogEntry,
  type AccelerationComponentChannel,
  type AccelerationComponentCompanionTerms,
  type AccelerationComponentId,
  type AccelerationComponentRelease,
  type AccelerationComponentSelectionField,
  type AccelerationComponentStorage,
  type AccelerationComponentTermsScope,
};

const sha256HexSchema = z.string().regex(/^[0-9a-f]{64}$/u, "Must be a 64-character lowercase SHA-256 hex digest.");
const revisionHexSchema = z.string().regex(/^[0-9a-f]{40}$/u, "Must be a 40-character lowercase revision hex digest.");

export function companionTermsCanonicalPayload(
  id: AccelerationComponentId,
  terms: Pick<
    AccelerationComponentCompanionTerms,
    "licenseId" | "termsVersion" | "scope" | "url" | "evidenceSha256"
  >,
): string {
  return JSON.stringify({
    componentId: id,
    licenseId: terms.licenseId,
    termsVersion: terms.termsVersion,
    scope: terms.scope,
    url: terms.url,
    evidenceSha256: terms.evidenceSha256,
  });
}

export const accelerationComponentConsentEntrySchema = z.strictObject({
  componentId: accelerationComponentIdSchema,
  acceptanceKey: sha256HexSchema,
  licenseId: z.string().min(1).max(160),
  termsVersion: z.string().min(1).max(96),
  scope: accelerationComponentTermsScopeSchema,
  acceptedAt: z.string().datetime(),
});
export type AccelerationComponentConsentEntry = z.infer<typeof accelerationComponentConsentEntrySchema>;

export const accelerationComponentConsentStoreSchema = z.strictObject({
  version: z.literal(1),
  consents: z.record(z.string().min(1).max(64), accelerationComponentConsentEntrySchema),
});
export type AccelerationComponentConsentStore = z.infer<typeof accelerationComponentConsentStoreSchema>;

export const accelerationComponentBuildSchema = z.strictObject({
  version: z.string().min(1).max(64),
  tag: z.string().min(1).max(96),
  revision: revisionHexSchema,
  channel: accelerationComponentChannelSchema,
  installPath: z.string().startsWith("/"),
  manifestPath: z.string().startsWith("/"),
  artifactUrl: z.string().url().max(1024),
  artifactSha256: sha256HexSchema,
  sizeBytes: z.number().int().nonnegative(),
  installedAt: z.string().datetime(),
  termsAcceptanceKey: sha256HexSchema.optional(),
});
export type AccelerationComponentBuild = z.infer<typeof accelerationComponentBuildSchema>;

export const accelerationComponentRecordSchema = z.strictObject({
  version: z.literal(1),
  componentId: accelerationComponentIdSchema,
  removalPending: z.literal(true).optional(),
  selected: z.boolean().optional(),
  targetModelId: z.string().min(1).max(2048).optional(),
  current: accelerationComponentBuildSchema.optional(),
  previous: accelerationComponentBuildSchema.optional(),
  updatedAt: z.string().datetime(),
});
export type AccelerationComponentRecord = z.infer<typeof accelerationComponentRecordSchema>;

export const ACCELERATION_COMPONENT_INCOMPLETE_MARKER = ".orvlet-incomplete";

export const accelerationComponentIdRequestSchema = z.strictObject({ componentId: accelerationComponentIdSchema });
export type AccelerationComponentIdRequest = z.infer<typeof accelerationComponentIdRequestSchema>;

export const accelerationComponentConsentRequestSchema = z.strictObject({
  componentId: accelerationComponentIdSchema,
  acceptanceKey: sha256HexSchema,
  accepted: z.boolean(),
});
export type AccelerationComponentConsentRequest = z.infer<typeof accelerationComponentConsentRequestSchema>;

export const accelerationComponentChannelRequestSchema = z.strictObject({
  componentId: accelerationComponentIdSchema,
  channel: accelerationComponentChannelSchema,
});
export type AccelerationComponentChannelRequest = z.infer<typeof accelerationComponentChannelRequestSchema>;

export const accelerationComponentInstallRequestSchema = z.strictObject({
  componentId: accelerationComponentIdSchema,
  revision: revisionHexSchema.optional(),
  channel: accelerationComponentChannelSchema.optional(),
  acceptConsentKey: sha256HexSchema.optional(),
});
export type AccelerationComponentInstallRequest = z.infer<typeof accelerationComponentInstallRequestSchema>;

export const accelerationComponentSelectRequestSchema = z.strictObject({
  componentId: accelerationComponentIdSchema,
  selected: z.boolean(),
  targetModelId: z.string().min(1).max(2048).optional(),
});
export type AccelerationComponentSelectRequest = z.infer<typeof accelerationComponentSelectRequestSchema>;

export interface AccelerationTargetModelSummary {
  readonly id: string;
  readonly name?: string;
  readonly format: string;
  readonly kind?: string;
  readonly mtp?: boolean | null;
}

export type AccelerationCompatibilityState =
  | "compatible-declared"
  | "builtin-ready"
  | "requires-target-model"
  | "incompatible-format"
  | "incompatible-platform";

export interface AccelerationComponentCompatibility {
  readonly state: AccelerationCompatibilityState;
  readonly badgeLabel: string;
  readonly reason: string;
  readonly matchingModelIds: readonly string[];
  readonly runtimeVerified: false;
}

export function evaluateAccelerationCompatibility(
  entry: AccelerationComponentCatalogEntry,
  context: {
    readonly platform: string;
    readonly arch: string;
    readonly installedModels?: readonly AccelerationTargetModelSummary[];
    readonly loadedModelId?: string;
  },
): AccelerationComponentCompatibility {
  const host = `${context.platform}-${context.arch}`;
  if (!entry.platforms.includes(host)) {
    return {
      state: "incompatible-platform",
      badgeLabel: "Unsupported platform",
      reason: `${entry.name} requires ${entry.platforms.join(", ")} (current host: ${host}).`,
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  if (entry.storage === "builtin") {
    return {
      state: "builtin-ready",
      badgeLabel: "Built-in · preflight required",
      reason:
        "Included in Orvlet Engine. Hardware admission and effective acceleration are checked by Engine.",
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  if (context.installedModels === undefined) {
    return {
      state: "requires-target-model",
      badgeLabel: "Target inventory unavailable",
      reason: "Open Model Library to inspect local checkpoints.",
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  const models = context.installedModels.filter((model) => !model.kind || model.kind === "chat");
  if (models.length === 0) {
    return {
      state: "requires-target-model",
      badgeLabel: "No target model",
      reason: `Install a compatible ${entry.supportedFormats.map((f) => f.toUpperCase()).join("/")} chat model to pair with ${entry.name}.`,
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  const formatMatches = models.filter((model) =>
    entry.supportedFormats.includes(model.format.toLowerCase() as "mlx" | "gguf"),
  );
  if (formatMatches.length === 0) {
    return {
      state: "incompatible-format",
      badgeLabel: `Requires ${entry.supportedFormats.map((f) => f.toUpperCase()).join("/")}`,
      reason: `No installed chat model matches ${entry.name}'s supported formats (${entry.supportedFormats.join(", ")}).`,
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  if (!entry.requiresEmbeddedMtpHead && !entry.companionTerms) {
    return {
      state: "requires-target-model",
      badgeLabel: "Exact pair unverified",
      reason: "Engine load admission checks the exact checkpoint, draft and runtime options.",
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  const matches = formatMatches.filter((model) => {
    if (entry.requiresEmbeddedMtpHead) return model.mtp === true;
    if (entry.compatibleModelHints.length === 0) return true;
    const haystack = `${model.id} ${model.name ?? ""}`.toLowerCase();
    return entry.compatibleModelHints.some((hint) => haystack.includes(hint));
  });
  if (matches.length === 0) {
    return {
      state: "requires-target-model",
      badgeLabel: entry.requiresEmbeddedMtpHead ? "No MTP checkpoint" : "No matching family",
      reason: entry.requiresEmbeddedMtpHead
        ? "No installed model declares an embedded MTP head."
        : `No installed ${entry.supportedFormats.join("/").toUpperCase()} model matches ${entry.name}'s declared target families (${entry.compatibleModelHints.join(", ")}).`,
      matchingModelIds: [],
      runtimeVerified: false,
    };
  }
  const loadedMatched = context.loadedModelId ? matches.some((m) => m.id === context.loadedModelId) : false;
  return {
    state: "compatible-declared",
    badgeLabel: loadedMatched ? "Declared (loaded target)" : "Declared match",
    reason: loadedMatched
      ? `Matches the currently loaded target model (${context.loadedModelId}). Loadability, correctness, and speedup remain unverified until tested.`
      : `Matches ${matches.length} installed target model${matches.length === 1 ? "" : "s"}. Loadability, correctness, and speedup remain unverified until tested.`,
    matchingModelIds: matches.map((m) => m.id),
    runtimeVerified: false,
  };
}

export type AccelerationComponentHealthState =
  | "healthy"
  | "built-in"
  | "not-installed"
  | "corrupted"
  | "missing-files"
  | "removal-pending"
  | "unverified";

export interface AccelerationComponentHealthCheck {
  readonly componentId: AccelerationComponentId;
  readonly state: AccelerationComponentHealthState;
  readonly checkedAt: string;
  readonly revision?: string;
  readonly sha256Verified?: boolean;
  readonly detail: string;
}

export interface AccelerationComponentInstallPreview {
  readonly componentId: AccelerationComponentId;
  readonly name: string;
  readonly kind: "install" | "update" | "swap";
  readonly channel: AccelerationComponentChannel;
  readonly release: AccelerationComponentRelease;
  readonly sourceUrl: string;
  readonly installPath: string;
  readonly diskEstimateBytes: number;
  readonly freeBytes?: number;
  readonly companionTerms: AccelerationComponentCompanionTerms;
  readonly consentAccepted: boolean;
  readonly blockers: readonly string[];
  readonly notes: readonly string[];
}

export interface AccelerationComponentStatus {
  readonly id: AccelerationComponentId;
  readonly name: string;
  readonly familyLabel: string;
  readonly description: string;
  readonly storage: AccelerationComponentStorage;
  readonly selectionField: AccelerationComponentSelectionField;
  readonly sourceUrl: string;
  readonly channel: AccelerationComponentChannel;
  readonly companionTerms?: AccelerationComponentCompanionTerms;
  readonly consentAccepted: boolean;
  readonly consentAcceptedAt?: string;
  readonly releases: readonly AccelerationComponentRelease[];
  readonly current?: AccelerationComponentBuild;
  readonly previous?: AccelerationComponentBuild;
  readonly updateAvailable?: AccelerationComponentRelease;
  readonly selected: boolean;
  readonly selectionAvailable?: boolean;
  readonly targetModelId?: string;
  readonly removalPending?: boolean;
  readonly recordDamaged?: boolean;
  readonly compatibility: AccelerationComponentCompatibility;
  readonly health: AccelerationComponentHealthCheck;
  readonly message?: string;
}

export interface AccelerationComponentsStatus {
  readonly components: readonly AccelerationComponentStatus[];
  readonly updatedAt: string;
}
