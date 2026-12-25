import { z } from "zod";
import { computeUsageCostUsd } from "./model-cost.js";
import type { ModelPriceData } from "./model-config.js";
import type { AppUsageSnapshot } from "./usage-stats.js";
import {
  formatUsageModelIdentityReference,
  isValidUsageModelEntry,
  isValidUsageModelIdentity,
  normalizeUsageModelIdentity,
  usageModelIdentityFromRow,
  usageModelIdentityKey,
  usageModelMappingSchema,
  USAGE_MODEL_IDENTITY_MAX_LENGTH,
  type UsageModelIdentity,
} from "./usage-model-identity.js";

export {
  formatUsageModelIdentityAccessibleName,
  formatUsageModelIdentityReference,
  isValidUsageModelEntry,
  isValidUsageModelIdentity,
  usageModelIdentityFromRow,
  usageModelIdentityKey,
  usageModelIdentitySchema,
  usageModelMappingSchema,
  type UsageModelIdentity,
  type UsageModelMapping,
} from "./usage-model-identity.js";

/**
 * How the Usage page presents models (rows 3118, 3119; specs/model-cost-and-budgets.md, "Usage view"):
 * a filter that hides listed models (or shows only listed ones) and a Map-to table that moves one
 * model's tokens and cost under another model's name and price. Pure: the stored usage is never
 * changed, so removing a filter or a mapping brings the original rows back.
 */

export const USAGE_MODEL_VIEW_MAX_ENTRIES = 200;
const ENTRY_MAX_LENGTH = USAGE_MODEL_IDENTITY_MAX_LENGTH;

export const usageModelViewSchema = z
  .object({
    filter: z
      .object({
        mode: z.enum(["off", "hide", "only"]).default("off"),
        /** A model id, or `providerId/modelId` to scope it to one provider. */
        entries: z.array(z.string().max(ENTRY_MAX_LENGTH)).max(USAGE_MODEL_VIEW_MAX_ENTRIES).default([]),
      })
      .strict()
      .default({ mode: "off", entries: [] }),
    /** Legacy filter/map text written by earlier builds: source model key (as an entry) → target key. */
    map: z.record(z.string().min(1).max(ENTRY_MAX_LENGTH), z.string().min(1).max(ENTRY_MAX_LENGTH)).default({}),
    /** Map-to choices saved by this editor as unambiguous identity pairs. */
    exactMappings: z.array(usageModelMappingSchema).max(USAGE_MODEL_VIEW_MAX_ENTRIES).default([]),
  })
  .strict();
export type UsageModelView = z.infer<typeof usageModelViewSchema>;
export const EMPTY_USAGE_MODEL_VIEW: UsageModelView = {
  filter: { mode: "off", entries: [] },
  map: {},
  exactMappings: [],
};

/** A configured model and its price, for re-pricing mapped usage and for the Map-to choices. */
export interface UsageCatalogModel {
  providerId: string;
  modelId: string;
  price?: ModelPriceData | null;
}

/** Splits user text (commas or new lines) into entries. */
export function parseUsageModelEntries(text: string): string[] {
  return text
    .split(/[\n,]/u)
    .map((part) => part.trim())
    .filter(Boolean)
    .slice(0, USAGE_MODEL_VIEW_MAX_ENTRIES);
}

export interface UsageModelTarget {
  identity: UsageModelIdentity;
  price: ModelPriceData | null;
}

export interface ResolvedUsageModelMapping {
  target: UsageModelIdentity;
  price: ModelPriceData | null;
  /** Exact modern entry or a legacy text entry. */
  origin: "exact" | "legacy";
  /** The legacy map key that produced this mapping, so Undo removes exactly that entry. */
  legacyKey?: string;
}

export interface UsageModelViewResolution {
  invalidEntries: string[];
  invalidMappings: string[];
  /** Configured and recorded identities that are usable as targets, de-duplicated by identity. */
  targets: UsageModelTarget[];
  /** True when at least one valid mapping is stored, even if no current row matches it. */
  hasMappings: boolean;
  mappingFor(identity: UsageModelIdentity): ResolvedUsageModelMapping | null;
  matchesFilter(identity: UsageModelIdentity): boolean;
}

function addTarget(
  targets: Map<string, UsageModelTarget>,
  providerId: string | null,
  modelId: string,
  price: ModelPriceData | null,
): void {
  const identity = normalizeUsageModelIdentity({ providerId, modelId });
  if (!isValidUsageModelIdentity(identity)) return;
  const key = usageModelIdentityKey(identity);
  const previous = targets.get(key);
  if (!previous) {
    targets.set(key, { identity, price });
  } else if (previous.price == null && price != null) {
    targets.set(key, { identity, price });
  }
}

function qualifiedIdentityMatches(
  text: string,
  targets: readonly UsageModelTarget[],
): UsageModelIdentity[] {
  return targets
    .filter((target) => target.identity.providerId !== null && formatUsageModelIdentityReference(target.identity) === text)
    .map((target) => target.identity);
}

function bareIdentityMatches(text: string, targets: readonly UsageModelTarget[]): UsageModelIdentity[] {
  return targets.filter((target) => target.identity.modelId === text).map((target) => target.identity);
}

function resolveLegacyTarget(
  text: string,
  targets: readonly UsageModelTarget[],
): { identity: UsageModelIdentity } | { issue: string } {
  const candidates = new Map<string, UsageModelIdentity>();
  for (const identity of [...qualifiedIdentityMatches(text, targets), ...bareIdentityMatches(text, targets)]) {
    candidates.set(usageModelIdentityKey(identity), identity);
  }
  if (candidates.size === 0) {
    return { issue: `target "${text}" is not a configured or recorded model` };
  }
  if (candidates.size > 1) {
    return { issue: `target "${text}" matches ${candidates.size} providers or model identities; choose provider/model with the editor` };
  }
  return { identity: [...candidates.values()][0]! };
}

function sameIdentity(left: UsageModelIdentity, right: UsageModelIdentity): boolean {
  return usageModelIdentityKey(left) === usageModelIdentityKey(right);
}

/**
 * Resolves the stored view against the snapshot and catalogue. Both the projection and the editor
 * use this helper, so precedence, ambiguity and identity matching cannot drift apart.
 *
 * Precedence for a source row: an exact modern mapping, then an exactly qualified legacy key, then a
 * legacy bare key. A bare legacy target is usable only while exactly one identity carries that name.
 */
export function resolveUsageModelView(
  snapshot: AppUsageSnapshot,
  view: UsageModelView | null | undefined,
  catalog: readonly UsageCatalogModel[] = [],
): UsageModelViewResolution {
  const effective = view ?? EMPTY_USAGE_MODEL_VIEW;
  const invalidEntries = effective.filter.entries.filter((entry) => !isValidUsageModelEntry(entry));
  const entries = effective.filter.entries.filter(isValidUsageModelEntry);
  const filtering = effective.filter.mode !== "off" && entries.length > 0;

  const targetsByIdentity = new Map<string, UsageModelTarget>();
  for (const model of catalog) {
    addTarget(targetsByIdentity, model.providerId, model.modelId, model.price ?? null);
  }
  for (const row of snapshot.models) {
    if (!row.modelId) continue;
    addTarget(targetsByIdentity, row.providerId ?? null, row.modelId, null);
  }
  const targets = [...targetsByIdentity.values()].sort((left, right) =>
    left.identity.modelId.localeCompare(right.identity.modelId) ||
    (left.identity.providerId ?? "").localeCompare(right.identity.providerId ?? ""),
  );

  const invalidMappings: string[] = [];
  const exactBySource = new Map<string, ResolvedUsageModelMapping>();
  const conflictingSources = new Set<string>();

  for (const mapping of effective.exactMappings) {
    const source = normalizeUsageModelIdentity(mapping.source);
    const target = normalizeUsageModelIdentity(mapping.target);
    if (!isValidUsageModelIdentity(source) || !isValidUsageModelIdentity(target)) {
      invalidMappings.push(
        `${formatUsageModelIdentityReference(source)} → ${formatUsageModelIdentityReference(target)} (invalid model identity)`,
      );
      continue;
    }
    const sourceKey = usageModelIdentityKey(source);
    const targetKey = usageModelIdentityKey(target);
    if (conflictingSources.has(sourceKey)) continue;
    const previous = exactBySource.get(sourceKey);
    if (previous) {
      if (usageModelIdentityKey(previous.target) !== targetKey) {
        exactBySource.delete(sourceKey);
        conflictingSources.add(sourceKey);
        invalidMappings.push(
          `${formatUsageModelIdentityReference(source)} → ${formatUsageModelIdentityReference(target)} (conflicting exact mappings)`,
        );
      }
      continue;
    }
    exactBySource.set(sourceKey, {
      target,
      price: targetsByIdentity.get(targetKey)?.price ?? null,
      origin: "exact",
    });
  }

  const legacyExact = new Map<string, ResolvedUsageModelMapping>();
  const legacyBare = new Map<string, ResolvedUsageModelMapping>();

  for (const [rawSource, rawTarget] of Object.entries(effective.map)) {
    const sourceText = rawSource.trim();
    const targetText = rawTarget.trim();
    if (!isValidUsageModelEntry(sourceText) || !isValidUsageModelEntry(targetText)) {
      invalidMappings.push(`${rawSource} → ${rawTarget}`);
      continue;
    }
    const target = resolveLegacyTarget(targetText, targets);
    if ("issue" in target) {
      invalidMappings.push(`${sourceText} → ${targetText} (${target.issue})`);
      continue;
    }
    const qualifiedSources = qualifiedIdentityMatches(sourceText, targets);
    if (qualifiedSources.length > 1) {
      invalidMappings.push(`${sourceText} → ${targetText} (source matches more than one provider/model)`);
      continue;
    }
    if (qualifiedSources.length === 1) {
      const source = qualifiedSources[0]!;
      if (sameIdentity(source, target.identity)) {
        invalidMappings.push(`${sourceText} → ${targetText} (source and target are the same model)`);
        continue;
      }
      const sourceKey = usageModelIdentityKey(source);
      if (!legacyExact.has(sourceKey)) {
        legacyExact.set(sourceKey, {
          target: target.identity,
          price: targetsByIdentity.get(usageModelIdentityKey(target.identity))?.price ?? null,
          origin: "legacy",
          legacyKey: rawSource,
        });
      }
      continue;
    }
    if (!legacyBare.has(sourceText)) {
      legacyBare.set(sourceText, {
        target: target.identity,
        price: targetsByIdentity.get(usageModelIdentityKey(target.identity))?.price ?? null,
        origin: "legacy",
        legacyKey: rawSource,
      });
    }
  }

  const matchesFilter = (identity: UsageModelIdentity): boolean => {
    if (!filtering) return true;
    const normalized = normalizeUsageModelIdentity(identity);
    const listed = entries.some((entry) => {
      const text = entry.trim();
      const qualified = qualifiedIdentityMatches(text, targets);
      if (qualified.length === 1) return sameIdentity(qualified[0]!, normalized);
      if (qualified.length > 1) return false;
      return normalized.modelId === text;
    });
    return effective.filter.mode === "hide" ? !listed : listed;
  };

  const mappingFor = (identity: UsageModelIdentity): ResolvedUsageModelMapping | null => {
    const normalized = normalizeUsageModelIdentity(identity);
    const key = usageModelIdentityKey(normalized);
    if (conflictingSources.has(key)) return null;
    const exact = exactBySource.get(key);
    if (exact) return sameIdentity(exact.target, normalized) ? null : exact;
    const qualified = legacyExact.get(key);
    if (qualified) return qualified;
    const bare = legacyBare.get(normalized.modelId);
    if (!bare) return null;
    return sameIdentity(bare.target, normalized) ? null : bare;
  };

  return {
    invalidEntries,
    invalidMappings,
    targets,
    hasMappings: exactBySource.size > 0 || legacyExact.size > 0 || legacyBare.size > 0,
    mappingFor,
    matchesFilter,
  };
}

type Row = AppUsageSnapshot["models"][number];

export interface UsageModelViewResult {
  snapshot: AppUsageSnapshot;
  /** Filter entries that are not usable; they are ignored. */
  invalidEntries: string[];
  /** Mappings whose source or target is not a usable, unambiguous key; they are ignored. */
  invalidMappings: string[];
  /** Whether anything changed the rows. */
  active: boolean;
  /** Model rows of the unmodified snapshot, for the editor. */
  hiddenModelIds: string[];
}

function addCost(left: number | null | undefined, right: number | null | undefined): number | null {
  if (left == null && right == null) return null;
  return (left ?? 0) + (right ?? 0);
}

/**
 * Applies the filter and the mappings to a usage snapshot. The filter is judged on the model that
 * made the requests, so a mapped model keeps its filter: hiding A hides A's usage even when A is
 * mapped to B. A mapped row is re-priced with its target's price (cache read and write tokens
 * included); a target without a price makes the moved tokens unpriced.
 */
export function applyUsageModelView(
  snapshot: AppUsageSnapshot,
  view: UsageModelView | null | undefined,
  catalog: readonly UsageCatalogModel[] = [],
): UsageModelViewResult {
  const effective = view ?? EMPTY_USAGE_MODEL_VIEW;
  const resolution = resolveUsageModelView(snapshot, effective, catalog);
  const { invalidEntries, invalidMappings, mappingFor, matchesFilter } = resolution;
  const filtering = effective.filter.mode !== "off" && effective.filter.entries.some(isValidUsageModelEntry);
  if (!resolution.hasMappings && !filtering) {
    return { snapshot, invalidEntries, invalidMappings, active: false, hiddenModelIds: [] };
  }

  const sourceNameCounts = new Map<string, number>();
  for (const row of snapshot.models) {
    if (row.modelId) sourceNameCounts.set(row.modelId, (sourceNameCounts.get(row.modelId) ?? 0) + 1);
  }
  const sourceLabel = (identity: UsageModelIdentity): string => {
    const repeated = (sourceNameCounts.get(identity.modelId) ?? 0) > 1;
    return repeated || identity.modelId.includes("/")
      ? `${identity.modelId} (${identity.providerId ?? "unknown provider"})`
      : identity.modelId;
  };

  const hiddenModelIds: string[] = [];
  const merged = new Map<string, Row & { mappedFrom?: string[] }>();
  for (const row of snapshot.models) {
    const identity = usageModelIdentityFromRow(row);
    const visible = filtering ? (identity ? matchesFilter(identity) : effective.filter.mode === "hide") : true;
    if (!visible) {
      if (row.modelId) hiddenModelIds.push(row.modelId);
      continue;
    }
    const mapping = identity ? mappingFor(identity) : null;
    let next: Row & { mappedFrom?: string[] } = row;
    if (mapping && identity) {
      const priced = computeUsageCostUsd(
        {
          inputTokens: row.inputTokens,
          outputTokens: row.outputTokens,
          cachedInputTokens: row.cacheReadTokens ?? 0,
          cacheWriteInputTokens: row.cacheCreationTokens ?? 0,
        },
        mapping.price,
      );
      next = {
        ...row,
        modelId: mapping.target.modelId,
        providerId: mapping.target.providerId,
        costUsd: priced ?? null,
        unpricedTokens: priced === undefined ? row.totalTokens : 0,
        mappedFrom: [sourceLabel(identity)],
      };
    }
    const key = JSON.stringify([next.providerId ?? null, next.modelId ?? ""]);
    const previous = merged.get(key);
    merged.set(
      key,
      previous
        ? {
            ...previous,
            totalTokens: previous.totalTokens + next.totalTokens,
            inputTokens: previous.inputTokens + next.inputTokens,
            outputTokens: previous.outputTokens + next.outputTokens,
            cacheReadTokens: (previous.cacheReadTokens ?? 0) + (next.cacheReadTokens ?? 0),
            cacheCreationTokens: (previous.cacheCreationTokens ?? 0) + (next.cacheCreationTokens ?? 0),
            requestCount: previous.requestCount + next.requestCount,
            costUsd: addCost(previous.costUsd, next.costUsd),
            unpricedTokens: (previous.unpricedTokens ?? 0) + (next.unpricedTokens ?? 0),
            mappedFrom: [...(previous.mappedFrom ?? []), ...(next.mappedFrom ?? [])],
          }
        : next,
    );
  }
  const rows = [...merged.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  const totalTokens = rows.reduce((sum, row) => sum + row.totalTokens, 0);
  const models = rows.map((row) => ({ ...row, share: totalTokens > 0 ? row.totalTokens / totalTokens : 0 }));

  const hasCacheFields = snapshot.models.every((row) => row.cacheReadTokens !== undefined);
  const inputTokens = models.reduce((sum, row) => sum + row.inputTokens, 0);
  const cacheReadTokens = hasCacheFields ? models.reduce((sum, row) => sum + (row.cacheReadTokens ?? 0), 0) : snapshot.summary.cacheReadTokens;
  const cacheCreationTokens = hasCacheFields ? models.reduce((sum, row) => sum + (row.cacheCreationTokens ?? 0), 0) : snapshot.summary.cacheCreationTokens;
  const costRows = models.filter((row) => row.costUsd != null);
  const dailyModelUsage = snapshot.dailyModelUsage.map((day) => {
    const byModel = new Map<string, (typeof day.models)[number]>();
    for (const item of day.models) {
      const identity = usageModelIdentityFromRow(item);
      const visible = filtering ? (identity ? matchesFilter(identity) : effective.filter.mode === "hide") : true;
      if (!visible) continue;
      const mapping = identity ? mappingFor(identity) : null;
      const target = mapping?.target ?? identity;
      const targetModelId = target?.modelId ?? item.modelId;
      const targetProvider = target ? target.providerId : (item.providerId ?? null);
      const key = JSON.stringify([targetProvider, targetModelId]);
      const previous = byModel.get(key);
      byModel.set(key, {
        modelId: targetModelId,
        ...(targetProvider !== null ? { providerId: targetProvider } : {}),
        totalTokens: (previous?.totalTokens ?? 0) + item.totalTokens,
      });
    }
    return { ...day, models: [...byModel.values()] };
  });
  return {
    snapshot: {
      ...snapshot,
      models,
      dailyModelUsage,
      summary: {
        ...snapshot.summary,
        totalTokens,
        inputTokens,
        outputTokens: models.reduce((sum, row) => sum + row.outputTokens, 0),
        cacheReadTokens,
        cacheCreationTokens,
        cacheHitRate: inputTokens > 0 ? cacheReadTokens / inputTokens : 0,
        costUsd: costRows.length > 0 ? costRows.reduce((sum, row) => sum + (row.costUsd ?? 0), 0) : null,
        unpricedTokens: models.reduce((sum, row) => sum + (row.unpricedTokens ?? 0), 0),
        favoriteModel: models[0] ? { modelId: models[0].modelId, totalTokens: models[0].totalTokens, share: models[0].share } : null,
      },
    },
    invalidEntries,
    invalidMappings,
    active: true,
    hiddenModelIds,
  };
}
