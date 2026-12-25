import { z } from "zod";

const tag = z
  .string()
  .trim()
  .min(2)
  .max(64)
  .refine((value) => {
    try {
      return Intl.getCanonicalLocales(value).length === 1;
    } catch {
      return false;
    }
  }, "A valid speech language is required.");
export const speechPreferencesSchema = z.array(tag);
const measurement = z
  .object({
    value: z.number().finite().nonnegative(),
    source: z.string().trim().min(1),
    conditions: z.string().trim().min(1),
    measuredAt: z.iso.datetime(),
    provenance: z.enum(["external", "this-mac"]),
  })
  .strict();
export const transcriptionModelSchema = z
  .object({
    id: z.string().trim().min(1),
    name: z.string().trim().min(1),
    source: z.string().trim().min(1),
    license: z.string().trim().min(1),
    backend: z.string().trim().min(1),
    compatible: z.boolean(),
    languages: z.array(tag).min(1).nullable(),
    installed: z.boolean(),
    downloadBytes: z.number().int().nonnegative().optional(),
    recommendation: z.number().int().nonnegative().optional(),
    accuracy: z.array(measurement.extend({ language: tag })).default([]),
    speed: measurement.optional(),
  })
  .strict();
export const transcriptionCatalogSchema = z
  .object({
    models: z.array(transcriptionModelSchema),
    selectedModelId: z.string().optional(),
    selectionUnavailable: z.boolean().optional(),
    recordedTestTranscript: z.string().optional(),
  })
  .strict()
  .refine(
    ({ models }) => new Set(models.map((model) => model.id)).size === models.length,
    "Duplicate model IDs.",
  );
export type TranscriptionModel = z.infer<typeof transcriptionModelSchema>;
export type TranscriptionSort = "recommendation" | "size" | "accuracy" | "speed";
export interface TranscriptionFilter {
  search: string;
  languages: readonly string[];
  installedOnly: boolean;
  sort: TranscriptionSort;
  accuracyLanguage: string;
}
export function speechLanguageMatches(requested: string, advertised: string): boolean {
  try {
    const wanted = Intl.getCanonicalLocales(requested)[0]!;
    const actual = Intl.getCanonicalLocales(advertised)[0]!;
    return wanted === actual || (!wanted.includes("-") && actual.startsWith(`${wanted}-`));
  } catch {
    return false;
  }
}
export function admitsTranscriptionModel(
  model: TranscriptionModel,
  languages: readonly string[],
): boolean {
  return (
    model.compatible &&
    !!model.languages?.length &&
    languages.every((language) =>
      model.languages!.some((available) => speechLanguageMatches(language, available)),
    )
  );
}
export function browseTranscriptionModels(
  models: readonly TranscriptionModel[],
  filter: TranscriptionFilter,
): TranscriptionModel[] {
  const metric = (model: TranscriptionModel): number | undefined => {
    switch (filter.sort) {
      case "size":
        return model.downloadBytes;
      case "recommendation":
        return model.recommendation;
      case "speed":
        return model.speed?.value;
      case "accuracy":
        return model.accuracy.find((entry) =>
          speechLanguageMatches(filter.accuracyLanguage, entry.language),
        )?.value;
    }
  };
  const search = filter.search.trim().toLowerCase();
  return models
    .filter(
      (model) =>
        admitsTranscriptionModel(model, filter.languages) &&
        (!filter.installedOnly || model.installed) &&
        `${model.name} ${model.id} ${model.source}`.toLowerCase().includes(search),
    )
    .map((model, index) => ({ model, index }))
    .sort((a, b) => {
      const left = metric(a.model),
        right = metric(b.model);
      return (
        (left === undefined
          ? right === undefined
            ? 0
            : 1
          : right === undefined
            ? -1
            : left - right) || a.index - b.index
      );
    })
    .map(({ model }) => model);
}

/** Local snapshot only; no source refresh or engine startup. All writes retain existing approvals. */
export interface LocalTranscriptionPort {
  /** Unique window/connection generation, replaced on reconnect; never a filesystem path. */
  readonly ownerKey: string;
  catalog(signal: AbortSignal): Promise<unknown>;
  speechPreferences(signal: AbortSignal): Promise<readonly string[]>;
  verify(modelId: string, signal: AbortSignal): Promise<boolean>;
  download(modelId: string, signal: AbortSignal): Promise<void>;
  select(modelId: string, language: string, signal: AbortSignal): Promise<void>;
}

/** Sender-scoped Main command transport; AbortSignal stays in the renderer. */
export const LOCAL_TRANSCRIPTION_CHANNEL = "orvlet:local-transcription";
export const nativeSpeechAssetSchema = z.tuple([
  z.literal("apple-on-device"),
  z.enum(["speechAnalyzer", "sfSpeech"]),
  tag,
]);
export function nativeSpeechAssetId(
  engine: "speechAnalyzer" | "sfSpeech",
  language: string,
): string {
  return JSON.stringify(nativeSpeechAssetSchema.parse(["apple-on-device", engine, language]));
}
const operation = { ownerKey: z.string().uuid(), operationId: z.string().uuid() };
export const localTranscriptionCommandSchema = z.discriminatedUnion("kind", [
  z.object({ ...operation, kind: z.literal("open") }).strict(),
  z.object({ ...operation, kind: z.literal("cancel") }).strict(),
  z.object({ ...operation, kind: z.literal("catalog") }).strict(),
  z.object({ ...operation, kind: z.literal("preferences") }).strict(),
  z.object({ ...operation, kind: z.literal("verify"), modelId: z.string().max(256) }).strict(),
  z.object({ ...operation, kind: z.literal("download"), modelId: z.string().max(256) }).strict(),
  z
    .object({
      ...operation,
      kind: z.literal("select"),
      modelId: z.string().max(256),
      language: tag,
    })
    .strict(),
]);
export type LocalTranscriptionCommand = z.infer<typeof localTranscriptionCommandSchema>;
export interface LocalTranscriptionBridge {
  localTranscriptionCommand(command: LocalTranscriptionCommand): Promise<unknown>;
}
