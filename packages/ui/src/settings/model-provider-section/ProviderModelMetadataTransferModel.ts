import type { ProviderModelMetadataEntry } from "@orvlet/provider";
import type { ModelPriceData } from "@orvlet/shared/model-config";
import type { ProviderSettingsFormModel } from "@/lib/providerSettingsFormTypes.js";

const PRICE_FIELDS = [
  ["inputPerMillion", "Input price"],
  ["outputPerMillion", "Output price"],
  ["cachedInputPerMillion", "Cached input price"],
  ["cacheWritePerMillion", "Cache write price"],
] as const satisfies readonly (readonly [keyof ModelPriceData, string])[];

const INPUT_MODALITY_FIELDS = [
  ["supportsImage", "Image input"],
  ["supportsVideo", "Video input"],
  ["supportsPdf", "PDF input"],
] as const;

interface ProviderModelMetadataChangeField {
  readonly field: string;
  readonly current: unknown;
  readonly imported: unknown;
}

type MutablePartial<T> = { -readonly [Key in keyof T]?: T[Key] };
type SupportedInputMetadata = NonNullable<ProviderModelMetadataEntry["inputFormat"]>;
type InputFormatSettings = {
  readonly supportsImage?: boolean | null;
  readonly supportsVideo?: boolean | null;
  readonly supportsPdf?: boolean | null;
};

export interface ProviderModelMetadataPreviewRow {
  readonly modelId: string;
  readonly fields: readonly ProviderModelMetadataChangeField[];
}

export interface ProviderModelMetadataPreview {
  readonly entries: readonly ProviderModelMetadataEntry[];
  readonly rows: readonly ProviderModelMetadataPreviewRow[];
  readonly matchedCount: number;
  readonly unmatchedModelIds: readonly string[];
}

function addChange<T extends object>(
  source: Partial<T> | undefined,
  current: Partial<T> | undefined,
  labelFor: (key: keyof T & string) => string,
  fields: ProviderModelMetadataChangeField[],
): MutablePartial<T> | undefined {
  if (!source) return undefined;
  const changed: MutablePartial<T> = {};
  for (const key of Object.keys(source) as (keyof T & string)[]) {
    const next = source[key];
    if (next === undefined || current?.[key] === next) continue;
    changed[key] = next;
    fields.push({ field: labelFor(key), current: current?.[key], imported: next });
  }
  return Object.keys(changed).length > 0 ? changed : undefined;
}

/** The interchange format carries known capability booleans; null settings mean unset and are omitted. */
function projectSupportedInputFormat(
  inputFormat: InputFormatSettings | null | undefined,
): SupportedInputMetadata | undefined {
  if (!inputFormat) return undefined;
  const supported = {
    ...(typeof inputFormat.supportsImage === "boolean"
      ? { supportsImage: inputFormat.supportsImage }
      : {}),
    ...(typeof inputFormat.supportsVideo === "boolean"
      ? { supportsVideo: inputFormat.supportsVideo }
      : {}),
    ...(typeof inputFormat.supportsPdf === "boolean"
      ? { supportsPdf: inputFormat.supportsPdf }
      : {}),
  };
  return Object.keys(supported).length > 0 ? supported : undefined;
}

/** Builds a field-level, exact-ID preview and a sparse batch for the settings service. */
export function buildProviderModelMetadataPreview(
  models: readonly ProviderSettingsFormModel[],
  sourceModels: readonly ProviderModelMetadataEntry[],
): ProviderModelMetadataPreview {
  const configured = new Map(models.map((model) => [model.modelId, model]));
  const entries: ProviderModelMetadataEntry[] = [];
  const rows: ProviderModelMetadataPreviewRow[] = [];
  const unmatchedModelIds: string[] = [];
  let matchedCount = 0;

  for (const source of sourceModels) {
    const model = configured.get(source.modelId);
    if (!model) {
      unmatchedModelIds.push(source.modelId);
      continue;
    }
    matchedCount += 1;
    const fields: ProviderModelMetadataChangeField[] = [];
    const entry: {
      modelId: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      price?: ModelPriceData;
      inputFormat?: ProviderModelMetadataEntry["inputFormat"];
      outputFormat?: ProviderModelMetadataEntry["outputFormat"];
    } = { modelId: source.modelId };
    const currentProperties = model.config.properties;
    if (
      source.contextWindow !== undefined &&
      currentProperties?.contextWindow !== source.contextWindow
    ) {
      entry.contextWindow = source.contextWindow;
      fields.push({
        field: "Context window",
        current: currentProperties?.contextWindow,
        imported: source.contextWindow,
      });
    }
    const sourceMax = source.maxOutputTokens;
    const currentMax = model.config.optionSpecs?.maxOutputTokens?.max;
    if (sourceMax !== undefined && currentMax !== sourceMax) {
      entry.maxOutputTokens = sourceMax;
      fields.push({ field: "Maximum output", current: currentMax, imported: sourceMax });
    }
    const price = addChange<ModelPriceData>(
      source.price,
      currentProperties?.price ?? undefined,
      (key) => PRICE_FIELDS.find(([priceKey]) => priceKey === key)?.[1] ?? key,
      fields,
    );
    if (price) entry.price = price;
    const inputFormat = addChange(
      source.inputFormat,
      projectSupportedInputFormat(currentProperties?.inputFormat),
      (key) => INPUT_MODALITY_FIELDS.find(([modalityKey]) => modalityKey === key)?.[1] ?? key,
      fields,
    );
    if (inputFormat) entry.inputFormat = inputFormat;
    const outputFormat = source.outputFormat?.supportsText;
    const currentOutputText = currentProperties?.outputFormat?.supportsText;
    if (outputFormat !== undefined && currentOutputText !== outputFormat) {
      entry.outputFormat = { supportsText: outputFormat };
      fields.push({ field: "Text output", current: currentOutputText, imported: outputFormat });
    }
    if (fields.length > 0) {
      entries.push(entry);
      rows.push({ modelId: source.modelId, fields });
    }
  }

  return { entries, rows, matchedCount, unmatchedModelIds };
}

/** Projects the current provider view into the supported, endpoint-free transfer schema. */
export function buildProviderModelMetadataExportEntries(
  models: readonly ProviderSettingsFormModel[],
): readonly ProviderModelMetadataEntry[] {
  return models.flatMap((model) => {
    const properties = model.config.properties;
    const entry: {
      modelId: string;
      contextWindow?: number;
      maxOutputTokens?: number;
      price?: ModelPriceData;
      inputFormat?: ProviderModelMetadataEntry["inputFormat"];
      outputFormat?: ProviderModelMetadataEntry["outputFormat"];
    } = { modelId: model.modelId };
    if (typeof properties?.contextWindow === "number")
      entry.contextWindow = properties.contextWindow;
    const maxOutput = model.config.optionSpecs?.maxOutputTokens?.max;
    if (typeof maxOutput === "number") entry.maxOutputTokens = maxOutput;
    if (properties?.price && Object.keys(properties.price).length > 0)
      entry.price = properties.price;
    const inputFormat = projectSupportedInputFormat(properties?.inputFormat);
    if (inputFormat) entry.inputFormat = inputFormat;
    if (typeof properties?.outputFormat?.supportsText === "boolean") {
      entry.outputFormat = { supportsText: properties.outputFormat.supportsText };
    }
    return Object.keys(entry).length > 1 ? [entry] : [];
  });
}

export function providerModelMetadataValueText(value: unknown): string {
  return value == null ? "Unset" : String(value);
}
