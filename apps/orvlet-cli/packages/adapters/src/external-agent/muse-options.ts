// Muse Code's own model catalog and reasoning-effort tiers (specs/external-agents.md, row 3113).
// The rows come from `model/list`; nothing is invented: a model or tier the tool did not list is
// never offered, and the effort control is absent when the selected model declares none.
import type { ExternalAgentOption, ExternalAgentOptionValue } from "@orvlet/contracts";

export const MUSE_MODEL_OPTION_ID = "model";
export const MUSE_EFFORT_OPTION_ID = "reasoningEffort";

export interface MuseModelRow {
  modelId: string;
  displayLabel: string;
  providerId?: string;
  profileId?: string | null;
  description?: string | null;
  variants?: readonly string[] | { kind: "unknown" };
  reasoningEffortVariants?: ReadonlyArray<{ tier: string; description?: string }>;
  defaultReasoningEffort?: string;
  isActive?: boolean;
  isDefault?: boolean;
}

export interface MuseCatalogSnapshot {
  models: MuseModelRow[];
  providerId?: string;
  profileId?: string | null;
}

function modelValue(row: MuseModelRow): ExternalAgentOptionValue {
  return {
    id: row.modelId,
    name: row.displayLabel || row.modelId,
    ...(row.description ? { description: row.description } : {}),
  };
}

/** The selectable effort tiers for one model, or an empty list when the catalog says "unknown". */
export function museEffortTiers(row: MuseModelRow | undefined): ExternalAgentOptionValue[] {
  if (!row) return [];
  if (Array.isArray(row.reasoningEffortVariants) && row.reasoningEffortVariants.length > 0) {
    return row.reasoningEffortVariants.map((tier) => ({
      id: tier.tier,
      name: tier.tier,
      ...(tier.description ? { description: tier.description } : {}),
    }));
  }
  return Array.isArray(row.variants) ? row.variants.map((tier) => ({ id: tier, name: tier })) : [];
}

/** The option rows for a catalog snapshot, with the user's stored choices applied when still valid. */
export function museOptionsFromCatalog(
  snapshot: MuseCatalogSnapshot,
  selected: Record<string, string> = {},
): ExternalAgentOption[] {
  const models = snapshot.models.filter((row) => row.modelId.trim().length > 0);
  if (models.length === 0) return [];
  const requestedModel = selected[MUSE_MODEL_OPTION_ID];
  const active =
    models.find((row) => row.modelId === requestedModel) ??
    models.find((row) => row.isActive) ??
    models.find((row) => row.isDefault) ??
    models[0]!;
  const options: ExternalAgentOption[] = [
    {
      id: MUSE_MODEL_OPTION_ID,
      name: "Model",
      category: "model",
      description: `Models ${snapshot.providerId ?? "Muse"} offers for this session.`,
      currentValue: active.modelId,
      values: models.map(modelValue),
    },
  ];
  const tiers = museEffortTiers(active);
  if (tiers.length > 0) {
    const requested = selected[MUSE_EFFORT_OPTION_ID];
    const current =
      tiers.find((tier) => tier.id === requested)?.id ??
      (active.defaultReasoningEffort && tiers.some((tier) => tier.id === active.defaultReasoningEffort)
        ? active.defaultReasoningEffort
        : tiers[0]!.id);
    options.push({
      id: MUSE_EFFORT_OPTION_ID,
      name: "Reasoning effort",
      category: "thought_level",
      description: `Reasoning effort this model supports.`,
      currentValue: current,
      values: tiers,
    });
  }
  return options;
}

/** The `session/setModel` selection for a catalog row. */
export function museModelSelection(row: MuseModelRow): { modelId: string; displayLabel: string; providerId?: string; profileId?: string | null } {
  return {
    modelId: row.modelId,
    displayLabel: row.displayLabel || row.modelId,
    ...(row.providerId ? { providerId: row.providerId } : {}),
    ...(row.profileId !== undefined ? { profileId: row.profileId } : {}),
  };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Maps one `model/list` result to the rows the option builder understands. */
export function museCatalogFromResult(value: unknown): MuseCatalogSnapshot {
  const result = asRecord(value);
  const models: MuseModelRow[] = (Array.isArray(result.models) ? result.models : [])
    .map(asRecord)
    .flatMap((row) => {
      const modelId = text(row.modelId) ?? "";
      if (!modelId) return [];
      const variants = Array.isArray(row.variants)
        ? row.variants.filter((item): item is string => typeof item === "string")
        : row.variants && typeof row.variants === "object"
          ? { kind: "unknown" as const }
          : undefined;
      const described = Array.isArray(row.reasoningEffortVariants)
        ? row.reasoningEffortVariants.map(asRecord).flatMap((tier) => {
            const name = text(tier.tier);
            return name ? [{ tier: name, ...(text(tier.description) ? { description: text(tier.description) } : {}) }] : [];
          })
        : undefined;
      return [{
        modelId,
        displayLabel: text(row.displayLabel) ?? modelId,
        ...(text(row.providerId) ? { providerId: text(row.providerId) } : {}),
        ...(row.profileId !== undefined ? { profileId: text(row.profileId) ?? null } : {}),
        ...(text(row.description) ? { description: text(row.description) } : {}),
        ...(variants ? { variants } : {}),
        ...(described ? { reasoningEffortVariants: described } : {}),
        ...(text(row.defaultReasoningEffort) ? { defaultReasoningEffort: text(row.defaultReasoningEffort) } : {}),
        isActive: row.isActive === true,
        isDefault: row.isDefault === true,
      }];
    });
  return {
    models,
    ...(text(result.providerId) ? { providerId: text(result.providerId) } : {}),
    ...(result.profileId !== undefined ? { profileId: text(result.profileId) ?? null } : {}),
  };
}
