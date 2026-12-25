import { z } from "zod";
import {
  modelPriceDataSchema,
  type ModelInputFormatData,
  type ModelOutputFormatData,
  type ModelPriceData,
} from "@orvlet/shared/model-config";

/** Maximum selected metadata file size accepted by both the UI and this parser. */
export const PROVIDER_MODEL_METADATA_FILE_MAX_BYTES = 16 * 1024 * 1024;

const ORVLET_MODEL_METADATA_FORMAT = "orvlet.provider-model-metadata" as const;
const ORVLET_MODEL_METADATA_VERSION = 1 as const;
const MAX_PROVIDER_COUNT = 1_000;
const MAX_MODEL_COUNT = 10_000;
const MAX_ID_LENGTH = 512;
const MAX_NAME_LENGTH = 256;

/**
 * Characters an identifier or name read from a file may not contain: C0 and C1 controls (NUL, BEL,
 * tab, newline, ...), Unicode format characters (bidirectional embeddings, overrides and isolates
 * such as U+202E, zero-width characters, the byte-order mark) and the line and paragraph separators.
 * They can hide or reorder what the user confirms, so such values are rejected, never stored.
 */
const UNSAFE_TEXT_CHARACTER = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
const UNSAFE_TEXT_CHARACTERS = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** Whether `text` contains a control, format (bidirectional, zero-width) or separator character. */
export function containsUnsafeTextCharacter(text: string): boolean {
  return UNSAFE_TEXT_CHARACTER.test(text);
}

/** `text` with every unsafe character replaced by U+FFFD, for showing a rejected value. */
export function replaceUnsafeTextCharacters(text: string): string {
  return text.replace(UNSAFE_TEXT_CHARACTERS, "\uFFFD");
}

export const UNSAFE_TEXT_CHARACTER_MESSAGE =
  "contains a control, bidirectional formatting or zero-width character";

const modelIdSchema = z.string().trim().min(1).max(MAX_ID_LENGTH);
/** An ID read from a file or sent by the renderer for a write: {@link modelIdSchema} without unsafe characters. */
const fileIdSchema = modelIdSchema.refine((value) => !containsUnsafeTextCharacter(value), {
  message: `The ID ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`,
});
/** A provider name read from a file, without unsafe characters. */
const fileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(MAX_NAME_LENGTH)
  .refine((value) => !containsUnsafeTextCharacter(value), {
    message: `The name ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`,
  });
const contextWindowSchema = z.number().int().safe().positive();
const maxOutputTokensSchema = z.number().int().safe().positive();
const inputFormatSchema = z
  .object({
    supportsImage: z.boolean().optional(),
    supportsVideo: z.boolean().optional(),
    supportsPdf: z.boolean().optional(),
  })
  .strict();
const outputFormatSchema = z.object({ supportsText: z.boolean().optional() }).strict();

/** Only the model facts Orvlet can safely apply from a selected metadata file. */
export interface ProviderModelMetadataEntry {
  readonly modelId: string;
  readonly contextWindow?: number;
  readonly maxOutputTokens?: number;
  readonly price?: ModelPriceData;
  /** Only modalities currently supported by the provider settings and attachment path. */
  readonly inputFormat?: Pick<
    Partial<ModelInputFormatData>,
    "supportsImage" | "supportsVideo" | "supportsPdf"
  >;
  readonly outputFormat?: Partial<ModelOutputFormatData>;
}

export interface ProviderModelMetadataSourceProvider {
  readonly providerId: string;
  readonly providerName: string;
  readonly models: readonly ProviderModelMetadataEntry[];
}

export interface ProviderModelMetadataImport {
  readonly format: "orvlet" | "models.dev";
  readonly providers: readonly ProviderModelMetadataSourceProvider[];
}

const providerModelMetadataEntrySchema = z
  .object({
    modelId: modelIdSchema,
    contextWindow: contextWindowSchema.optional(),
    maxOutputTokens: maxOutputTokensSchema.optional(),
    price: modelPriceDataSchema.optional(),
    inputFormat: inputFormatSchema.optional(),
    outputFormat: outputFormatSchema.optional(),
  })
  .strict();

/** Runtime validation for provider-service calls; renderer input is never trusted at the Host boundary. */
export function validateProviderModelMetadataEntries(
  value: unknown,
): readonly ProviderModelMetadataEntry[] {
  const parsed = z.array(providerModelMetadataEntrySchema).max(MAX_MODEL_COUNT).safeParse(value);
  if (!parsed.success) throw new Error("The model metadata update is invalid.");
  const entries = parsed.data.map((entry) =>
    metadataEntry(entry.modelId, {
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      price: entry.price,
      inputFormat: entry.inputFormat,
      outputFormat: entry.outputFormat,
    }),
  );
  uniqueModels(entries);
  return Object.freeze(entries);
}

/** One model of a provider being created from a catalog file; metadata fields are optional. */
export type ProviderInitialModel = ProviderModelMetadataEntry;

/** Most models one provider may be created with (the same cap as one metadata file provider). */
export const PROVIDER_INITIAL_MODEL_MAX_COUNT = MAX_MODEL_COUNT;

/**
 * Runtime validation of the models a new provider is created with: unique IDs, at most
 * {@link PROVIDER_INITIAL_MODEL_MAX_COUNT}, and only supported, valid metadata. Unlike a metadata
 * update, a model may carry no metadata at all.
 */
export function validateProviderInitialModels(value: unknown): readonly ProviderInitialModel[] {
  const parsed = z
    .array(providerModelMetadataEntrySchema)
    .min(1)
    .max(MAX_MODEL_COUNT)
    .safeParse(value);
  if (!parsed.success) throw new Error("The models for the new provider are invalid.");
  if (parsed.data.some((entry) => containsUnsafeTextCharacter(entry.modelId))) {
    throw new Error(`A model ID for the new provider ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`);
  }
  const models = parsed.data.map((entry) => {
    const { modelId, ...fields } = entry;
    if (Object.values(fields).every((field) => field === undefined)) {
      const id = modelIdSchema.parse(modelId);
      return Object.freeze({ modelId: id }) as ProviderInitialModel;
    }
    return metadataEntry(modelId, fields);
  });
  uniqueModels(models);
  return Object.freeze(models);
}

const orvletModelMetadataEntrySchema = z
  .object({
    id: fileIdSchema,
    contextWindow: contextWindowSchema.optional(),
    maxOutputTokens: maxOutputTokensSchema.optional(),
    price: modelPriceDataSchema.optional(),
    inputFormat: inputFormatSchema.optional(),
    outputFormat: outputFormatSchema.optional(),
  })
  .strict();

const orvletDocumentSchema = z
  .object({
    format: z.literal(ORVLET_MODEL_METADATA_FORMAT),
    version: z.literal(ORVLET_MODEL_METADATA_VERSION),
    provider: z
      .object({ id: fileIdSchema, name: fileNameSchema })
      .strict(),
    models: z.array(orvletModelMetadataEntrySchema).max(MAX_MODEL_COUNT),
  })
  .strict();

const modalityValues = new Set(["text", "image", "video", "audio", "pdf"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function metadataEntry(
  modelId: unknown,
  source: {
    contextWindow?: unknown;
    maxOutputTokens?: unknown;
    price?: unknown;
    inputFormat?: unknown;
    outputFormat?: unknown;
  },
): ProviderModelMetadataEntry {
  const parsedId = modelIdSchema.safeParse(modelId);
  if (!parsedId.success) throw new Error("The metadata file contains an invalid model ID.");

  const entry: {
    modelId: string;
    contextWindow?: number;
    maxOutputTokens?: number;
    price?: ModelPriceData;
    inputFormat?: Pick<
      Partial<ModelInputFormatData>,
      "supportsImage" | "supportsVideo" | "supportsPdf"
    >;
    outputFormat?: Partial<ModelOutputFormatData>;
  } = { modelId: parsedId.data };

  if (source.contextWindow !== undefined) {
    const parsed = contextWindowSchema.safeParse(source.contextWindow);
    if (!parsed.success) throw new Error("The metadata file contains an invalid context window.");
    entry.contextWindow = parsed.data;
  }
  if (source.maxOutputTokens !== undefined) {
    const parsed = maxOutputTokensSchema.safeParse(source.maxOutputTokens);
    if (!parsed.success) throw new Error("The metadata file contains an invalid output limit.");
    entry.maxOutputTokens = parsed.data;
  }
  if (source.price !== undefined) {
    const parsed = modelPriceDataSchema.safeParse(source.price);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      throw new Error("The metadata file contains an invalid price.");
    }
    entry.price = parsed.data;
  }
  if (source.inputFormat !== undefined) {
    const parsed = inputFormatSchema.safeParse(source.inputFormat);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      throw new Error("The metadata file contains invalid input modalities.");
    }
    entry.inputFormat = parsed.data;
  }
  if (source.outputFormat !== undefined) {
    const parsed = outputFormatSchema.safeParse(source.outputFormat);
    if (!parsed.success || Object.keys(parsed.data).length === 0) {
      throw new Error("The metadata file contains invalid output modalities.");
    }
    entry.outputFormat = parsed.data;
  }
  if (
    entry.contextWindow === undefined &&
    entry.maxOutputTokens === undefined &&
    entry.price === undefined &&
    entry.inputFormat === undefined &&
    entry.outputFormat === undefined
  ) {
    throw new Error("The metadata file contains a model with no supported metadata.");
  }
  return Object.freeze(entry);
}

function uniqueModels(models: readonly ProviderModelMetadataEntry[]): void {
  const seen = new Set<string>();
  for (const model of models) {
    if (seen.has(model.modelId)) throw new Error("The metadata file repeats a model ID.");
    seen.add(model.modelId);
  }
}

function parseOrvletDocument(value: unknown): ProviderModelMetadataImport {
  const parsed = orvletDocumentSchema.safeParse(value);
  if (!parsed.success) {
    throw new Error("The selected file is not a supported Orvlet model metadata file.");
  }
  const models = parsed.data.models.map((model) =>
    metadataEntry(model.id, {
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      price: model.price,
      inputFormat: model.inputFormat,
      outputFormat: model.outputFormat,
    }),
  );
  uniqueModels(models);
  return Object.freeze({
    format: "orvlet",
    providers: Object.freeze([
      Object.freeze({
        providerId: parsed.data.provider.id,
        providerName: parsed.data.provider.name,
        models: Object.freeze(models),
      }),
    ]),
  });
}

function numericField(record: Record<string, unknown> | undefined, field: string): unknown {
  return record?.[field];
}

/** models.dev writes 0 for a limit a model does not have (image, audio, embedding models): unset. */
function modelsDevLimit(value: unknown): unknown {
  return value === 0 ? undefined : value;
}

function optionalRecord(value: unknown, label: string): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) throw new Error(`The metadata file contains invalid ${label}.`);
  return value;
}

function importedModalities(value: unknown): readonly string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    throw new Error("The metadata file contains invalid modalities.");
  }
  return value.filter((item): item is string => modalityValues.has(item));
}

/**
 * Supported metadata of one models.dev model record, or null when it has none. Throws when the
 * record or a supported field is malformed.
 */
export function parseModelsDevModelMetadata(value: unknown): ProviderModelMetadataEntry | null {
  if (!isRecord(value)) throw new Error("The metadata file contains an invalid model entry.");
  if (typeof value.id === "string" && containsUnsafeTextCharacter(value.id)) {
    throw new Error(`A model ID ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`);
  }
  const limits = optionalRecord(value.limit, "model limits");
  const costs = optionalRecord(value.cost, "model prices");
  const modalities = optionalRecord(value.modalities, "model modalities");
  const inputModalities = importedModalities(modalities?.input);
  const outputModalities = importedModalities(modalities?.output);

  const price: Record<string, number> = {};
  for (const [sourceKey, targetKey] of [
    ["input", "inputPerMillion"],
    ["output", "outputPerMillion"],
    ["cache_read", "cachedInputPerMillion"],
    ["cache_write", "cacheWritePerMillion"],
  ] as const) {
    const amount = numericField(costs, sourceKey);
    if (amount !== undefined) price[targetKey] = amount as number;
  }

  const source = {
    contextWindow: modelsDevLimit(numericField(limits, "context")),
    maxOutputTokens: modelsDevLimit(numericField(limits, "output")),
    ...(Object.keys(price).length === 0 ? {} : { price }),
    ...(inputModalities === undefined
      ? {}
      : {
          inputFormat: {
            supportsImage: inputModalities.includes("image"),
            supportsVideo: inputModalities.includes("video"),
            supportsPdf: inputModalities.includes("pdf"),
          },
        }),
    ...(outputModalities === undefined
      ? {}
      : { outputFormat: { supportsText: outputModalities.includes("text") } }),
  };
  if (Object.values(source).every((item) => item === undefined)) return null;
  return metadataEntry(value.id, source);
}

function parseModelsDevDocument(value: unknown): ProviderModelMetadataImport {
  if (!isRecord(value))
    throw new Error("The selected file is not a supported models.dev api.json file.");
  const providers: ProviderModelMetadataSourceProvider[] = [];
  const providerIds = new Set<string>();
  for (const [providerKey, rawProvider] of Object.entries(value)) {
    if (!isRecord(rawProvider) || !isRecord(rawProvider.models)) continue;
    const providerId = fileIdSchema.safeParse(rawProvider.id ?? providerKey);
    const providerName = fileNameSchema.safeParse(rawProvider.name);
    if (!providerId.success || !providerName.success) {
      throw new Error("The metadata file contains an invalid provider entry.");
    }
    if (providerIds.has(providerId.data)) {
      throw new Error("The metadata file repeats a provider ID.");
    }
    providerIds.add(providerId.data);
    const modelRows = Object.values(rawProvider.models);
    if (modelRows.length > MAX_MODEL_COUNT) {
      throw new Error("The metadata file contains too many models for one provider.");
    }
    const models = modelRows.flatMap((model) => {
      const parsed = parseModelsDevModelMetadata(model);
      return parsed ? [parsed] : [];
    });
    uniqueModels(models);
    providers.push(
      Object.freeze({
        providerId: providerId.data,
        providerName: providerName.data,
        models: Object.freeze(models),
      }),
    );
    if (providers.length > MAX_PROVIDER_COUNT) {
      throw new Error("The metadata file contains too many providers.");
    }
  }
  if (providers.length === 0) {
    throw new Error("The selected file is not a supported models.dev api.json file.");
  }
  return Object.freeze({ format: "models.dev", providers: Object.freeze(providers) });
}

/** Parses the user-selected Orvlet JSON format or models.dev api.json without retaining extra fields. */
export function parseProviderModelMetadataFile(text: string): ProviderModelMetadataImport {
  if (new TextEncoder().encode(text).byteLength > PROVIDER_MODEL_METADATA_FILE_MAX_BYTES) {
    throw new Error("The selected metadata file is larger than 16 MiB.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The selected metadata file is not valid JSON.");
  }
  if (isRecord(value) && value.format === ORVLET_MODEL_METADATA_FORMAT) {
    return parseOrvletDocument(value);
  }
  return parseModelsDevDocument(value);
}

/** Serializes the selected provider's supported metadata in Orvlet's stable, importable format. */
export function serializeProviderModelMetadataFile(input: {
  readonly providerId: string;
  readonly providerName: string;
  readonly models: readonly ProviderModelMetadataEntry[];
}): string {
  const providerId = modelIdSchema.safeParse(input.providerId);
  const providerName = z.string().trim().min(1).max(MAX_NAME_LENGTH).safeParse(input.providerName);
  if (!providerId.success || !providerName.success) {
    throw new Error("The provider cannot be exported because its identity is invalid.");
  }
  if (input.models.length > MAX_MODEL_COUNT) {
    throw new Error("The provider has too many models to export.");
  }
  const seen = new Set<string>();
  const models = input.models.map((entry) => {
    const id = modelIdSchema.safeParse(entry.modelId);
    if (!id.success) throw new Error("A model cannot be exported because its ID is invalid.");
    if (seen.has(id.data)) throw new Error("The provider contains duplicate model IDs.");
    seen.add(id.data);
    const parsed = metadataEntry(entry.modelId, {
      contextWindow: entry.contextWindow,
      maxOutputTokens: entry.maxOutputTokens,
      price: entry.price,
      inputFormat: entry.inputFormat,
      outputFormat: entry.outputFormat,
    });
    return {
      id: parsed.modelId,
      ...(parsed.contextWindow === undefined ? {} : { contextWindow: parsed.contextWindow }),
      ...(parsed.maxOutputTokens === undefined ? {} : { maxOutputTokens: parsed.maxOutputTokens }),
      ...(parsed.price === undefined ? {} : { price: parsed.price }),
      ...(parsed.inputFormat === undefined ? {} : { inputFormat: parsed.inputFormat }),
      ...(parsed.outputFormat === undefined ? {} : { outputFormat: parsed.outputFormat }),
    };
  });
  const document = orvletDocumentSchema.parse({
    format: ORVLET_MODEL_METADATA_FORMAT,
    version: ORVLET_MODEL_METADATA_VERSION,
    provider: { id: providerId.data, name: providerName.data },
    models,
  });
  return `${JSON.stringify(document, null, 2)}\n`;
}
