import { z } from "zod";
import {
  PROVIDER_INITIAL_MODEL_MAX_COUNT,
  PROVIDER_MODEL_METADATA_FILE_MAX_BYTES,
  UNSAFE_TEXT_CHARACTER_MESSAGE,
  containsUnsafeTextCharacter,
  parseModelsDevModelMetadata,
  replaceUnsafeTextCharacters,
  type ProviderInitialModel,
} from "./model-metadata-file.js";
import type { ProviderApiType } from "./config/provider-config.js";

// A provider catalog file is a models.dev `api.json` the user selected (specs/custom-model-catalog.md,
// "Add a provider from a catalog file"). Orvlet ships no catalog and never fetches one; this module
// only turns the selected file's untrusted contents into provider candidates.

const MAX_PROVIDER_COUNT = 1_000;
const MAX_ID_LENGTH = 512;
const MAX_NAME_LENGTH = 256;
const MAX_URL_LENGTH = 2_048;

/** The API format a catalog record's `npm` package implies; other packages imply none. */
const CATALOG_PACKAGE_API_TYPES: Readonly<Record<string, ProviderApiType>> = Object.freeze({
  "@ai-sdk/openai-compatible": "openai-chat-completions",
  "@ai-sdk/anthropic": "anthropic-messages",
  "@ai-sdk/openai": "openai-responses",
});

export type ProviderCatalogApiType = ProviderApiType;

export interface ProviderCatalogRecord {
  readonly providerId: string;
  readonly providerName: string;
  /** Present only for an absolute http(s) URL without credentials or fragment. */
  readonly baseUrl?: string;
  /** Present only for a package whose protocol Orvlet knows. */
  readonly apiType?: ProviderCatalogApiType;
  /** Enabled models in file order, deprecated ones excluded. */
  readonly models: readonly ProviderInitialModel[];
  /** How many of {@link models} carry supported metadata. */
  readonly modelsWithMetadata: number;
  readonly deprecatedModelCount: number;
  /** Models skipped because they do not answer in text (image, video, audio, embedding, reranking). */
  readonly nonChatModelCount: number;
  /** Set when the record cannot be added; the record is still listed. */
  readonly unavailableReason?: string;
}

export interface ProviderCatalogFile {
  readonly format: "models.dev";
  readonly records: readonly ProviderCatalogRecord[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Control, bidirectional-formatting (e.g. U+202E) and zero-width characters can hide or reorder what
// the user confirms in the preview, so an ID or name containing one makes the record unavailable.
const safeText = (value: string) => !containsUnsafeTextCharacter(value);
const idSchema = z.string().trim().min(1).max(MAX_ID_LENGTH).refine(safeText);
const nameSchema = z.string().trim().min(1).max(MAX_NAME_LENGTH).refine(safeText);

function hasUnsafeText(value: unknown): boolean {
  return typeof value === "string" && containsUnsafeTextCharacter(value);
}

/**
 * The base URL a catalog record may give a provider: an absolute http(s) URL with no user name,
 * password, fragment or control/formatting character. Anything else yields undefined, and the user enters the endpoint.
 */
export function providerCatalogBaseUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (text.length === 0 || text.length > MAX_URL_LENGTH) return undefined;
  // URL parsing silently drops tabs and newlines; such text is rejected rather than stored as given.
  if (containsUnsafeTextCharacter(text)) return undefined;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return undefined;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
  if (url.username || url.password || url.hash || !url.hostname) return undefined;
  return text;
}

/** The API format a catalog record's package implies, or undefined. */
export function providerCatalogApiType(packageName: unknown): ProviderCatalogApiType | undefined {
  if (typeof packageName !== "string") return undefined;
  return Object.hasOwn(CATALOG_PACKAGE_API_TYPES, packageName)
    ? CATALOG_PACKAGE_API_TYPES[packageName]
    : undefined;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseRecord(key: string, raw: Record<string, unknown>): ProviderCatalogRecord {
  const rawId = typeof raw.id === "string" ? raw.id : key;
  const parsedId = idSchema.safeParse(rawId);
  // A rejected ID is still listed (as unavailable), with its unsafe characters shown as U+FFFD.
  const providerId = parsedId.success
    ? parsedId.data
    : replaceUnsafeTextCharacters(rawId.slice(0, MAX_ID_LENGTH));
  const parsedName = nameSchema.safeParse(raw.name);
  const providerName = parsedName.success ? parsedName.data : providerId;
  const baseUrl = providerCatalogBaseUrl(raw.api);
  const apiType = providerCatalogApiType(raw.npm);
  const base = {
    providerId,
    providerName,
    ...(baseUrl === undefined ? {} : { baseUrl }),
    ...(apiType === undefined ? {} : { apiType }),
  };
  const unavailable = (reason: string): ProviderCatalogRecord =>
    Object.freeze({
      ...base,
      models: Object.freeze([]),
      modelsWithMetadata: 0,
      deprecatedModelCount: 0,
      nonChatModelCount: 0,
      unavailableReason: reason,
    });
  if (hasUnsafeText(rawId)) {
    return unavailable(`The provider ID ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`);
  }
  if (!parsedId.success) return unavailable("The record has no valid provider ID.");
  if (hasUnsafeText(raw.name)) {
    return unavailable(`The provider name ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`);
  }
  if (!parsedName.success) return unavailable("The record has no valid provider name.");
  const modelRows = Object.values(raw.models as Record<string, unknown>);
  const models: ProviderInitialModel[] = [];
  const seen = new Set<string>();
  let modelsWithMetadata = 0;
  let deprecatedModelCount = 0;
  let nonChatModelCount = 0;
  for (const row of modelRows) {
    if (!isRecord(row)) return unavailable("A model entry is not an object.");
    if (row.status === "deprecated") {
      deprecatedModelCount += 1;
      continue;
    }
    if (!answersInText(row)) {
      nonChatModelCount += 1;
      continue;
    }
    if (hasUnsafeText(row.id)) return unavailable(`A model ID ${UNSAFE_TEXT_CHARACTER_MESSAGE}.`);
    const id = idSchema.safeParse(row.id);
    if (!id.success) return unavailable("A model has no valid ID.");
    if (seen.has(id.data)) return unavailable(`The model ID ${id.data} is repeated.`);
    seen.add(id.data);
    let metadata: ProviderInitialModel | null;
    try {
      metadata = parseModelsDevModelMetadata(row);
    } catch (error) {
      return unavailable(`Model ${id.data}: ${message(error)}`);
    }
    if (metadata) modelsWithMetadata += 1;
    models.push(metadata ?? Object.freeze({ modelId: id.data }));
  }
  if (models.length === 0) return unavailable("The record has no chat models.");
  if (models.length > PROVIDER_INITIAL_MODEL_MAX_COUNT) {
    return unavailable("The record has too many models.");
  }
  return Object.freeze({
    ...base,
    models: Object.freeze(models),
    modelsWithMetadata,
    deprecatedModelCount,
    nonChatModelCount,
  });
}

/** A chat model: not typed as embedding/reranking, and text among its output modalities when listed. */
function answersInText(row: Record<string, unknown>): boolean {
  if (row.type === "embedding" || row.type === "reranking") return false;
  const modalities = isRecord(row.modalities) ? row.modalities : undefined;
  const output = modalities?.output;
  return !Array.isArray(output) || output.includes("text");
}

/**
 * Lists the provider records of a user-selected models.dev `api.json`. A malformed record is kept
 * with its reason so one bad record never hides the others; a file that is not JSON, is too large or
 * has no provider records fails.
 */
export function parseProviderCatalogFile(text: string): ProviderCatalogFile {
  if (new TextEncoder().encode(text).byteLength > PROVIDER_MODEL_METADATA_FILE_MAX_BYTES) {
    throw new Error("The selected catalog file is larger than 16 MiB.");
  }
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error("The selected catalog file is not valid JSON.");
  }
  if (!isRecord(value)) {
    throw new Error("The selected file is not a models.dev api.json provider catalog.");
  }
  const records: ProviderCatalogRecord[] = [];
  for (const [key, raw] of Object.entries(value)) {
    if (!isRecord(raw) || !isRecord(raw.models)) continue;
    if (records.length >= MAX_PROVIDER_COUNT) {
      throw new Error("The selected catalog file contains too many providers.");
    }
    records.push(parseRecord(key, raw));
  }
  if (records.length === 0) {
    throw new Error("The selected file is not a models.dev api.json provider catalog.");
  }
  const ids = new Set<string>();
  const unique = records.map((record) => {
    if (!ids.has(record.providerId)) {
      ids.add(record.providerId);
      return record;
    }
    return Object.freeze({
      ...record,
      models: Object.freeze([]),
      modelsWithMetadata: 0,
      unavailableReason: "The provider ID is repeated in the file.",
    });
  });
  return Object.freeze({ format: "models.dev", records: Object.freeze(unique) });
}
