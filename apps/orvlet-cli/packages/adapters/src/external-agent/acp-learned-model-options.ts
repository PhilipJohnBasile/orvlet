// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Version-keyed persistent model reasoning/config options cache for ACP agents (row 3305;
// specs/external-agents.md). Cached options are trusted only for the exact binary configuration
// and reported agent version they were read from, and invalidated on binary version change.
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ExternalAgentOption, ExternalAgentOptionValue } from "@orvlet/contracts";

/** Model-specific options (such as `thought_level` / reasoning effort) indexed by model slug/id. */
export type AcpLearnedModelOptionsMap = ReadonlyMap<string, ReadonlyArray<ExternalAgentOption>>;

export interface AcpLearnedBindingInput {
  readonly agentId: string;
  readonly command: string;
  readonly args?: readonly string[];
  readonly source?: string;
  readonly distribution?: string;
}

export interface AcpLearnedModelOptionsStoreOptions {
  readonly cacheDir: string;
  readonly instanceKey: string;
  readonly binding: AcpLearnedBindingInput;
  readonly onPersistWarning?: (error: unknown) => void;
}

export interface AcpLearnedModelOptionsStore {
  readonly filePath: string;
  get(): AcpLearnedModelOptionsMap;
  getVersion(): string | null;
  setVersion(version: string | null): Promise<void>;
  learn(
    modelId: string,
    options: ReadonlyArray<ExternalAgentOption>,
    source: "live" | "discovered",
  ): Promise<void>;
  clear(): Promise<void>;
}

const VALID_CATEGORIES = new Set<ExternalAgentOption["category"]>([
  "model",
  "mode",
  "thought_level",
  "other",
]);

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

export function hashLearnedCacheKey(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

function cloneOptionValue(item: ExternalAgentOptionValue): ExternalAgentOptionValue {
  return {
    id: item.id,
    name: item.name,
    ...(item.description !== undefined ? { description: item.description } : {}),
  };
}

function cloneOption(option: ExternalAgentOption): ExternalAgentOption {
  return {
    id: option.id,
    name: option.name,
    category: option.category,
    ...(option.description !== undefined ? { description: option.description } : {}),
    currentValue: option.currentValue,
    values: option.values.map(cloneOptionValue),
    ...(option.allowCustom !== undefined ? { allowCustom: option.allowCustom } : {}),
  };
}

function optionsEqual(
  left: ReadonlyArray<ExternalAgentOption>,
  right: ReadonlyArray<ExternalAgentOption>,
): boolean {
  return canonicalJson(left) === canonicalJson(right);
}

function parseStoredOptionValue(raw: unknown): ExternalAgentOptionValue | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== "string" || !record.id || typeof record.name !== "string") return null;
  if (record.description !== undefined && typeof record.description !== "string") return null;
  return {
    id: record.id,
    name: record.name,
    ...(typeof record.description === "string" ? { description: record.description } : {}),
  };
}

function parseStoredOption(raw: unknown): ExternalAgentOption | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.id !== "string" ||
    !record.id ||
    typeof record.name !== "string" ||
    typeof record.category !== "string" ||
    !VALID_CATEGORIES.has(record.category as ExternalAgentOption["category"]) ||
    typeof record.currentValue !== "string" ||
    !Array.isArray(record.values)
  ) {
    return null;
  }
  if (record.description !== undefined && typeof record.description !== "string") return null;
  if (record.allowCustom !== undefined && typeof record.allowCustom !== "boolean") return null;
  const values: ExternalAgentOptionValue[] = [];
  for (const rawValue of record.values) {
    const parsed = parseStoredOptionValue(rawValue);
    if (!parsed) return null;
    values.push(parsed);
  }
  return {
    id: record.id,
    name: record.name,
    category: record.category as ExternalAgentOption["category"],
    ...(typeof record.description === "string" ? { description: record.description } : {}),
    currentValue: record.currentValue,
    values,
    ...(typeof record.allowCustom === "boolean" ? { allowCustom: record.allowCustom } : {}),
  };
}

interface StoredDocument {
  readonly binding: string;
  readonly version: string | null;
  readonly models: Map<string, ReadonlyArray<ExternalAgentOption>>;
}

function decodeStoredDocument(raw: string): StoredDocument | undefined {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return undefined;
    const record = parsed as Record<string, unknown>;
    if (
      typeof record.binding !== "string" ||
      (record.version !== null && typeof record.version !== "string") ||
      typeof record.models !== "object" ||
      record.models === null ||
      Array.isArray(record.models)
    ) {
      return undefined;
    }
    const models = new Map<string, ReadonlyArray<ExternalAgentOption>>();
    for (const [modelId, rawList] of Object.entries(record.models as Record<string, unknown>)) {
      if (!modelId || !Array.isArray(rawList)) return undefined;
      const options: ExternalAgentOption[] = [];
      for (const item of rawList) {
        const option = parseStoredOption(item);
        if (!option) return undefined;
        options.push(option);
      }
      models.set(modelId, options);
    }
    return { binding: record.binding, version: record.version, models };
  } catch {
    return undefined;
  }
}

interface LearnedState {
  readonly version: string | null;
  readonly models: Map<string, ReadonlyArray<ExternalAgentOption>>;
  readonly saved: { readonly version: string | null; readonly models: Map<string, ReadonlyArray<ExternalAgentOption>> } | undefined;
}

/**
 * Creates a version-keyed persistent store for model-specific ACP options.
 * Disk entries stay staged until `setVersion` confirms the running binary's version matches;
 * any binary version or launch-binding change invalidates stale cached options.
 */
export async function createAcpLearnedModelOptionsStore(
  input: AcpLearnedModelOptionsStoreOptions,
): Promise<AcpLearnedModelOptionsStore> {
  const filePath = join(
    input.cacheDir,
    `acp-model-options-${hashLearnedCacheKey(input.instanceKey)}.json`,
  );
  const binding = hashLearnedCacheKey({
    agentId: input.binding.agentId,
    command: input.binding.command,
    args: input.binding.args ?? [],
    source: input.binding.source ?? "catalog",
    distribution: input.binding.distribution ?? "local",
  });

  const savedRaw = await readFile(filePath, "utf8").catch(() => undefined);
  const decoded = savedRaw !== undefined ? decodeStoredDocument(savedRaw) : undefined;
  let state: LearnedState = {
    version: null,
    models: new Map(),
    saved:
      decoded?.binding === binding
        ? { version: decoded.version, models: decoded.models }
        : undefined,
  };

  let queue: Promise<void> = Promise.resolve();

  const persist = async (current: LearnedState): Promise<void> => {
    const tempPath = `${filePath}.${randomUUID()}.tmp`;
    try {
      await mkdir(input.cacheDir, { recursive: true, mode: 0o700 });
      const payload = JSON.stringify({
        binding,
        version: current.version,
        models: Object.fromEntries(current.models),
      });
      await writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
      await rename(tempPath, filePath);
    } catch (error) {
      await rm(tempPath, { force: true }).catch(() => undefined);
      input.onPersistWarning?.(error);
    }
  };

  const update = (mutate: (current: LearnedState) => LearnedState): Promise<void> => {
    const next = queue.then(async () => {
      const updated = mutate(state);
      if (updated === state) return;
      state = updated;
      await persist(updated);
    });
    queue = next.catch(() => undefined);
    return next;
  };

  return {
    filePath,
    get(): AcpLearnedModelOptionsMap {
      return new Map(
        [...state.models.entries()].map(([modelId, opts]) => [modelId, opts.map(cloneOption)]),
      );
    },
    getVersion(): string | null {
      return state.version;
    },
    setVersion(rawVersion: string | null): Promise<void> {
      const version = rawVersion?.trim() ? rawVersion.trim() : null;
      return update((current) => {
        if (version === null || version === current.version) return current;
        // Options learned earlier in this run came from this same binary before version was set.
        const learnedThisRun = current.version === null ? current.models : new Map<string, ReadonlyArray<ExternalAgentOption>>();
        const stored =
          current.saved?.version === version
            ? current.saved.models
            : new Map<string, ReadonlyArray<ExternalAgentOption>>();
        return {
          version,
          models: new Map([...stored, ...learnedThisRun]),
          saved: undefined,
        };
      });
    },
    learn(
      modelId: string,
      options: ReadonlyArray<ExternalAgentOption>,
      source: "live" | "discovered",
    ): Promise<void> {
      const trimmedId = modelId.trim();
      if (!trimmedId) return Promise.resolve();
      const normalized = options.map(cloneOption);
      return update((current) => {
        const existing = current.models.get(trimmedId);
        if (
          existing !== undefined &&
          (source === "discovered" || optionsEqual(existing, normalized))
        ) {
          return current;
        }
        const nextModels = new Map(current.models);
        nextModels.set(trimmedId, normalized);
        return { ...current, models: nextModels };
      });
    },
    clear(): Promise<void> {
      return update((current) => ({ ...current, models: new Map(), saved: undefined }));
    },
  };
}

export interface AcpCatalogModelEntry {
  readonly slug: string;
  readonly isCustom?: boolean;
  readonly isDefault?: boolean;
  readonly options?: ReadonlyArray<ExternalAgentOption>;
}

/** Merges learned options onto catalog models that lack them, keeping self-advertised options first. */
export function withAcpLearnedModelOptions<T extends AcpCatalogModelEntry>(
  models: ReadonlyArray<T>,
  learned: AcpLearnedModelOptionsMap,
): T[] {
  if (learned.size === 0) return [...models];
  return models.map((model) => {
    const cached = learned.get(model.slug);
    if (model.isCustom || model.isDefault === true || cached === undefined) return model;
    const current = model.options ?? [];
    const missing = cached.filter((opt) => !current.some((existing) => existing.id === opt.id));
    if (missing.length === 0) return model;
    return {
      ...model,
      options: [...current, ...missing.map(cloneOption)],
    };
  });
}

/**
 * Visible models whose options no session has reported yet: favorites first, then user model order,
 * then catalog order. Models that already advertise a `thought_level` option are skipped.
 */
export function acpModelsToDiscover(input: {
  readonly models: ReadonlyArray<AcpCatalogModelEntry>;
  readonly learned: AcpLearnedModelOptionsMap;
  readonly favorites?: ReadonlyArray<string>;
  readonly modelOrder?: ReadonlyArray<string>;
  readonly hiddenModels?: ReadonlyArray<string>;
}): string[] {
  const hidden = new Set(input.hiddenModels ?? []);
  const rankOf = (slugs: ReadonlyArray<string>) =>
    new Map(slugs.map((slug, index) => [slug, index] as const));
  const favRank = rankOf(input.favorites ?? []);
  const orderRank = rankOf(input.modelOrder ?? []);
  const catRank = rankOf(input.models.map((m) => m.slug));
  const score = (ranks: ReadonlyMap<string, number>, slug: string) =>
    ranks.get(slug) ?? Number.POSITIVE_INFINITY;

  return input.models
    .filter(
      (model) =>
        !model.isCustom &&
        model.isDefault !== true &&
        !hidden.has(model.slug) &&
        !input.learned.has(model.slug) &&
        !(model.options ?? []).some((opt) => opt.category === "thought_level"),
    )
    .map((model) => model.slug)
    .sort(
      (a, b) =>
        score(favRank, a) - score(favRank, b) ||
        score(orderRank, a) - score(orderRank, b) ||
        score(catRank, a) - score(catRank, b),
    );
}
