import { z } from "zod";
import { modelRoleDefaultsSchema, modelSelectionSchema } from "@orvlet/shared/model-selection";
import {
  predictiveOutcomeHistorySchema,
  predictiveRoutingSettingSchema,
} from "@orvlet/shared/predictive-routing";
import { completeModelConfigDataSchema, modelConfigDataSchema } from "@orvlet/shared/model-config";
import {
  parsePersonalModelConfigRules,
  parsePersonalProviderConfigMap,
  extractManualModelConfig,
  manualModelConfigSchema,
  RETIRED_PROVIDER_ACCESS_TYPES,
  type ProviderConfigLayerUpdate,
} from "@orvlet/provider";
import {
  assertProviderEndpointsContainNoCredentials,
  ProviderCredentialStorageError,
} from "./provider-credentials.js";

const CURRENT_SCHEMA_VERSION = 1 as const;

type ProviderConfigFileMigration = (input: unknown) => unknown;

const migrations: ReadonlyMap<number, ProviderConfigFileMigration> = new Map();

const storedProviderConfigSchema = z
  .object({
    schemaVersion: z.literal(CURRENT_SCHEMA_VERSION),
    config: z
      .object({
        providerOrder: z.array(z.string().min(1)).optional(),
        providerConfigRules: z.unknown(),
        modelConfigRules: z.unknown(),
        defaultModelSelection: modelSelectionSchema.optional(),
        modelRoleDefaults: modelRoleDefaultsSchema.optional(),
        predictiveRouting: predictiveRoutingSettingSchema.optional(),
        predictiveOutcomeHistory: predictiveOutcomeHistorySchema.optional(),
      })
      .strict(),
  })
  .strict();

export class UnsupportedProviderConfigVersionError extends Error {
  readonly version: number | null;

  constructor(message: string, version: number | null) {
    super(message);
    this.name = "UnsupportedProviderConfigVersionError";
    this.version = version;
  }
}

export function decodeProviderConfigFile(input: unknown): ProviderConfigLayerUpdate {
  let candidate = input;
  let version = readSchemaVersion(candidate);
  if (version === null) {
    throw new UnsupportedProviderConfigVersionError("Provider Config Lack of schemaVersion", null);
  }
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new UnsupportedProviderConfigVersionError(
      `Provider Config schemaVersion ${version} Higher than current support ${CURRENT_SCHEMA_VERSION}`,
      version,
    );
  }
  while (version < CURRENT_SCHEMA_VERSION) {
    const migration = migrations.get(version);
    if (!migration) {
      throw new UnsupportedProviderConfigVersionError(
        `Lack of Provider Config schemaVersion ${version} to ${version + 1} The Migrants`,
        version,
      );
    }
    candidate = migration(candidate);
    const nextVersion = requireSchemaVersion(candidate);
    if (nextVersion !== version + 1) {
      throw new Error(
        `Provider Config Migrants must be schemaVersion ${version} Migration to ${version + 1}`,
      );
    }
    version = nextVersion;
  }
  const parsed = storedProviderConfigSchema.parse(candidate);
  assertNoRetiredCredentialRecords(parsed.config.providerConfigRules);
  const update = Object.freeze({
    providers: parsePersonalProviderConfigMap(parsed.config.providerConfigRules),
    models: parsePersonalModelConfigRules(
      normalizeLegacyManualRules(parsed.config.modelConfigRules),
    ),
    providerOrder: parsed.config.providerOrder,
    ...(parsed.config.defaultModelSelection === undefined
      ? {}
      : { defaultModelSelection: parsed.config.defaultModelSelection }),
    ...(hasRoleDefaults(parsed.config.modelRoleDefaults)
      ? { modelRoleDefaults: parsed.config.modelRoleDefaults }
      : {}),
    ...(parsed.config.predictiveRouting === undefined
      ? {}
      : { predictiveRouting: parsed.config.predictiveRouting }),
    ...(parsed.config.predictiveOutcomeHistory === undefined
      ? {}
      : { predictiveOutcomeHistory: parsed.config.predictiveOutcomeHistory }),
  });
  assertProviderEndpointsContainNoCredentials(update);
  return update;
}

/**
 * Rules with a retired hosted-account access type are dropped when the file is parsed. A rule that still
 * carries credential material (an API key, a credential reference or request headers) is refused instead, so
 * the next write cannot discard a user-owned secret; rules without credential material are dropped quietly.
 */
function assertNoRetiredCredentialRecords(input: unknown): void {
  if (!isRecord(input) || !Array.isArray(input.providerRules)) return;
  for (const rule of input.providerRules) {
    if (!isRecord(rule) || !isRecord(rule.config) || !isRecord(rule.config.access)) continue;
    const access = rule.config.access;
    const type = access.type;
    if (typeof type !== "string" || !RETIRED_PROVIDER_ACCESS_TYPES.has(type)) continue;
    const headers = isRecord(rule.config.api) ? rule.config.api.headers : undefined;
    const holdsCredential =
      hasNonBlankString(access.apiKey) ||
      hasNonBlankString(access.credentialRef) ||
      (isRecord(headers) && Object.keys(headers).length > 0);
    if (holdsCredential) {
      throw new ProviderCredentialStorageError(
        "The provider file contains retired account credentials that require an explicit conversion. The original file has been preserved.",
      );
    }
  }
}

function hasNonBlankString(value: unknown): boolean {
  return typeof value === "string" && value.trim().length > 0;
}

const legacyCompleteManualSchema = completeModelConfigDataSchema.extend({
  enabled: modelConfigDataSchema.shape.enabled,
});

// The former editor has MFJS When manual must fill items; only after hiding the document boundaries identify the old legal forms,
// Extract the existing edited fields to avoid the entire personal configuration failure to load or continue to freeze the system capacity.
const legacyEditableManualSchema = manualModelConfigSchema.extend({
  properties: manualModelConfigSchema.shape.properties.extend({
    requiresMfjsToolSchema:
      completeModelConfigDataSchema.shape.properties.shape.requiresMfjsToolSchema,
  }),
});

function normalizeLegacyManualRules(input: unknown): unknown {
  if (!isRecord(input) || !Array.isArray(input.manualProviderModelRules)) return input;
  return {
    ...input,
    manualProviderModelRules: input.manualProviderModelRules.map((rule: unknown) => {
      if (!isRecord(rule) || manualModelConfigSchema.safeParse(rule.config).success) return rule;
      // Only recognize old complete shapes, not unknown/Damage configuration was successful by removing fields; public writing entries still strictly refused to hide the sheets.
      const legacy = z
        .union([legacyCompleteManualSchema, legacyEditableManualSchema])
        .safeParse(rule.config);
      return legacy.success ? { ...rule, config: extractManualModelConfig(legacy.data) } : rule;
    }),
  };
}

export function encodeProviderConfigFile(update: ProviderConfigLayerUpdate) {
  return {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    config: {
      ...(update.providerOrder === undefined ? {} : { providerOrder: update.providerOrder }),
      providerConfigRules: { providerRules: update.providers.toJSON() },
      modelConfigRules: update.models.toPersonalJSON(),
      ...(update.defaultModelSelection === undefined
        ? {}
        : { defaultModelSelection: update.defaultModelSelection }),
      ...(hasRoleDefaults(update.modelRoleDefaults)
        ? { modelRoleDefaults: update.modelRoleDefaults }
        : {}),
      ...(update.predictiveRouting === undefined
        ? {}
        : { predictiveRouting: update.predictiveRouting }),
      ...(update.predictiveOutcomeHistory === undefined ||
      update.predictiveOutcomeHistory.entries.length === 0
        ? {}
        : { predictiveOutcomeHistory: update.predictiveOutcomeHistory }),
    },
  };
}

/** An empty role map is not written, so clearing the last role leaves the file as before the feature. */
function hasRoleDefaults(
  value: ProviderConfigLayerUpdate["modelRoleDefaults"],
): value is NonNullable<ProviderConfigLayerUpdate["modelRoleDefaults"]> {
  return value !== undefined && Object.values(value).some((selection) => selection !== undefined);
}

function readSchemaVersion(input: unknown): number | null {
  if (!isRecord(input) || !("schemaVersion" in input)) return null;
  const version = input.schemaVersion;
  if (!Number.isInteger(version) || (version as number) < 0) {
    throw new UnsupportedProviderConfigVersionError(
      "Provider Config schemaVersion It must be a negative number",
      null,
    );
  }
  return version as number;
}

function requireSchemaVersion(input: unknown): number {
  const version = readSchemaVersion(input);
  if (version === null) {
    throw new UnsupportedProviderConfigVersionError(
      "Provider Config Migrants must produce a versioned file",
      null,
    );
  }
  return version;
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === "object" && input !== null && !Array.isArray(input);
}
