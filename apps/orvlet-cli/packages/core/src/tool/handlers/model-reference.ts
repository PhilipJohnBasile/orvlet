// ============================================================
// Resolution of the model (`subagent_model` input → a single choice)
// ============================================================
//
// Functional purity, zero I/O: host facts enter through `ModelCatalogPort` (contracts in
// `interfaces/model-catalog.port.ts`). The analysis itself stays in core. The reason for the split is **testability** —
// Three-tier matching, case-insensitive comparison, archive testing and "what to say when nothing matches" are the only places in this set that will be changed repeatedly
// And once they are mixed with the port, they can only be tested by integration tests.
//
// Only one call point: `resolveInput` in `CreateWorkflow` / `AmendWorkflow`. The analysis must happen
// Confirm the window **beforehand** — the window shows the model that will take effect, and unresolved calls should not open the window at all.

import type { ModelCatalogEntry, ModelSelection } from "@orvlet/contracts";
import {
  ORVLET_MODEL_REASONING_SEPARATOR,
  formatModelPickerValue,
  parseModelPickerValue,
} from "@orvlet/shared/model-selection";

/**
 * Result: a failure carries `candidates`: after a model gets a name wrong, the most useful next message is "here is
 * what does exist" — otherwise it will just guess again.
 */
type ModelReferenceResolution =
  | { ok: true; selection: ModelSelection; entry: ModelCatalogEntry; canonical: string }
  | {
      ok: false;
      reason: "not_found" | "ambiguous" | "disabled" | "reasoning_level_unknown";
      message: string;
      candidates: ModelCatalogEntry[];
    };

/**
 * `not_found` lists lines up to a limit. A single query across dozens of providers can list several hundred lines, and this document is
 * injected directly into the model — the remaining wording is "the rest is in ListModels", which is **the way to get everything**,
 * and it is not truncated.
 */
const MODEL_REFERENCE_CANDIDATE_LINES = 40;

/**
 * The model name the user gives is resolved to a single result. Three tiers, ordered from most to least specific (the order is part of the specificity):
 *
 *   1. `providerId/modelId` — the full name matches exactly;
 *   2. a bare `modelId` that resolves under only one provider;
 *   3. a bare `modelId` that resolves under many providers → prefer the one in **the current session**, otherwise `ambiguous`.
 *
 * All comparisons are case-insensitive: the registry does not offer different display names for the same `modelId`, so there is no "find another label" round.
 * This covers the case where the name the user gives and the id differ only in case and the provider prefix.
 *
 * Disabled entries are **never silent**: return `disabled` only when matching a disabled entry, and include its reason. Silently skipping
 * to pick another model gives the user a model he doesn't want; a silent pick only blows up when the first sub-agent speaks.
 *
 * `$level`, when given, must be a legal level for the model (or `reasoning_level_unknown`); a missing registration means
 * models without levels get no options. `canonical` is the picker form, using the registry's own spelling — from then on the
 * `run-launched` journal event, the two read faces and the confirmation window all use it.
 */
export function resolveModelReference(
  text: string,
  entries: ModelCatalogEntry[],
): ModelReferenceResolution {
  const { reference, level } = splitReasoningLevel(text.trim());
  const matches = matchEntries(reference, entries);
  if (matches.length === 0) return notFoundResolution(text, entries);

  const enabled = matches.filter((entry) => entry.disabledReason === undefined);
  if (enabled.length === 0) return disabledResolution(text, matches);

  // Tier 2/3: the full name goes here — when the same provider/model appears twice in the host's directory, quietly take the first.
  // "Which one am I choosing?" — no answer.
  const entry = enabled.length === 1 ? enabled[0]! : enabled.find((candidate) => candidate.current);
  if (entry === undefined) return ambiguousResolution(text, enabled);

  const options = resolveReasoningOptions(entry, level);
  if (options === undefined) {
    // `resolveReasoningOptions` only returns undefined when you've passed slots and they didn't match, so `level` must be present here.
    return reasoningLevelUnknownResolution(text, entry, level ?? "");
  }

  const selection: ModelSelection = {
    // The registration is written, not by the user: `canonical` must be able to be filled back in on the next call.
    providerId: entry.providerId,
    modelId: entry.modelId,
    ...options,
  };
  return { ok: true, selection, entry, canonical: formatModelPickerValue(selection) };
}

/**
 * After the unification `subagent_model` → Structured choice.**Only in handler by R**: The tracks that have passed
 * `resolveInput` the analysis, so it is not possible to solve it, may only be someone that has turned around the unification — it is a link failure, and the link failure calls out,
 * Instead of quietly throwing out the model that the user wants (the sub-agent would run quietly on the session model, nobody could see it).
 */
export function parseWorkflowSubagentModel(canonical: string | undefined): ModelSelection | undefined {
  if (canonical === undefined) return undefined;
  try {
    return parseModelPickerValue(canonical);
  } catch (cause) {
    throw new Error(
      `workflow subagent_model reached the handler un-canonicalised: ${canonical}`,
      { cause },
    );
  }
}

/**
 * The sub-agent model enters into force in the result document (`CreateWorkflow` and `AmendWorkflow` Shared, shaped images
 * `describeWorkflowConcurrencyLimit`).**It only appears when the model is set**: Run on the session model run no
 * More than one word can only make the model think what they have chosen.
 *
 * Clarifies that subagent model overrides apply to the subagent rather than the parent session.
 */
export function describeWorkflowSubagentModel(canonical: string | undefined): string {
  if (canonical === undefined) return "";
  return ` Subagents run on ${canonical} (the main agent stays on the session model).`;
}

/** Regulations of the catalogue id (excluding the level):`ListModels` of `id` The same line in the failure list. */
export function formatModelCatalogId(entry: ModelCatalogEntry): string {
  return `${entry.providerId}/${entry.modelId}`;
}

/**
 * Cut out `$level`. Search for the starting point provider The separation (`parseModelPickerValue` The same amount: provider id
 * There will not be `$`, But the whole series as a model will be given `a$b/c` This distorted string is cut in the wrong place.
 */
function splitReasoningLevel(text: string): { reference: string; level?: string } {
  const providerSeparatorIndex = text.indexOf("/");
  const searchFrom = providerSeparatorIndex + 1;
  const index = text.indexOf(ORVLET_MODEL_REASONING_SEPARATOR, searchFrom);
  // An empty side (`$high`, `qwen3$`) is not a reasoning level but a typo; let it fall through to
  // not_found so the caller lists the valid models.
  if (index <= searchFrom || index >= text.length - 1) return { reference: text };
  return { reference: text.slice(0, index), level: text.slice(index + 1) };
}

/** The second 1, 2 Category of candidates: With `/` Unlike the full name, don’t get naked `modelId` and more. */
function matchEntries(reference: string, entries: ModelCatalogEntry[]): ModelCatalogEntry[] {
  const providerSeparatorIndex = reference.indexOf("/");
  if (providerSeparatorIndex > 0) {
    const providerId = reference.slice(0, providerSeparatorIndex);
    const modelId = reference.slice(providerSeparatorIndex + 1);
    return entries.filter(
      (entry) => sameToken(entry.providerId, providerId) && sameToken(entry.modelId, modelId),
    );
  }
  return entries.filter((entry) => sameToken(entry.modelId, reference));
}

/**
 * Select the file. return `undefined` The given slot is invalid (call point returns on this basis) `reasoning_level_unknown`);
 * Returns empty object when model does not support reasoning levels, distinct from undefined.
 */
function resolveReasoningOptions(
  entry: ModelCatalogEntry,
  level: string | undefined,
): { options?: { reasoningLevel: string } } | undefined {
  if (level !== undefined) {
    // Register your own scripture wins: users beat `HIGH` to be in the directory `high`, otherwise canonical Replacing once and transforming.
    const matched = entry.reasoningLevels.find((candidate) => sameToken(candidate, level));
    return matched === undefined ? undefined : { options: { reasoningLevel: matched } };
  }
  if (entry.reasoningLevels.length === 0 || entry.defaultReasoningLevel === undefined) return {};
  return { options: { reasoningLevel: entry.defaultReasoningLevel } };
}

/**
 * Not found: listed **optional** of id. Prohibited not to enter the list — choose the model from a list that it has selected or not needed
 * It’s only a second failure. The current session hits that one `[current]`: It is the equivalent of “no thing” that is marked
 * The model only knows to choose it is not to choose.
 */
function notFoundResolution(text: string, entries: ModelCatalogEntry[]): ModelReferenceResolution {
  const candidates = entries.filter((entry) => entry.disabledReason === undefined);
  const shown = candidates.slice(0, MODEL_REFERENCE_CANDIDATE_LINES);
  const overflow = candidates.length - shown.length;
  const lines = shown.map(
    (entry) => `${formatModelCatalogId(entry)}${entry.current ? " [current]" : ""}`,
  );
  if (overflow > 0) lines.push(`… and ${overflow} more.`);
  const body =
    candidates.length === 0
      ? "No models are configured on this host."
      : ["Available models:", ...lines].join("\n");
  return {
    ok: false,
    reason: "not_found",
    message: `No configured model matches \`${text}\`. ${body}\n\nPass one of these ids, or call ListModels.`,
    candidates,
  };
}

/** The same name hangs on several provider Next, and none of them are currently sessioned: only the caller can write the full name. */
function ambiguousResolution(
  text: string,
  candidates: ModelCatalogEntry[],
): ModelReferenceResolution {
  const lines = candidates.map((entry) => formatModelCatalogId(entry));
  return {
    ok: false,
    reason: "ambiguous",
    message: `\`${text}\` is configured under more than one provider:\n${lines.join("\n")}\n\nPass the full \`providerId/modelId\` of the one you want.`,
    candidates,
  };
}

/** Only match disabled entries: state the reason together with it, otherwise the user sees "this model does not exist" while it is clearly in the list. */
function disabledResolution(
  text: string,
  candidates: ModelCatalogEntry[],
): ModelReferenceResolution {
  const lines = candidates.map(
    (entry) => `${formatModelCatalogId(entry)} — ${entry.disabledReason}`,
  );
  return {
    ok: false,
    reason: "disabled",
    message: `\`${text}\` matches a model that cannot be used on this host:\n${lines.join("\n")}\n\nResolve that with the user, or call ListModels and pick another id.`,
    candidates,
  };
}

/** The slot is not legal: the model is correct, but the slot is wrong — the list is given **this model** the level, not the complete catalog. */
function reasoningLevelUnknownResolution(
  text: string,
  entry: ModelCatalogEntry,
  level: string,
): ModelReferenceResolution {
  const id = formatModelCatalogId(entry);
  const levels =
    entry.reasoningLevels.length === 0
      ? `${id} has no reasoning levels — drop the \`$\` suffix.`
      : `Its levels are: ${entry.reasoningLevels.join(", ")}.${
          entry.defaultReasoningLevel === undefined
            ? ""
            : ` Omit the suffix to use ${entry.defaultReasoningLevel}.`
        }`;
  return {
    ok: false,
    reason: "reasoning_level_unknown",
    message: `\`${level}\` is not a reasoning level of ${id}. ${levels}`,
    candidates: [entry],
  };
}

/** id The comparative diameter: the two ends go empty after the size of the writing is not sensitive id It is an identificator, not a free text. */
function sameToken(left: string, right: string): boolean {
  return left.trim().toLowerCase() === right.trim().toLowerCase();
}
