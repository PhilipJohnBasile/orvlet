// "Compare with…" from the model picker (row P2-3, specs/ui-redesign.md "Phase 2 and 3"): the picked model is handed to the
// Compare models page once, through session storage, like the other one-time Settings intents (`settingsNavigation.ts`).
import { decodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";

const COMPARE_PRESELECT_KEY = "orvlet-settings-compare-model-intent";

/** The comparison's model id for a picker value: `providerId/modelId`, or null when the value names no model. */
export function comparisonModelIdFromPickerValue(value: string): string | null {
  const parsed = decodeCustomModelValue(value);
  return parsed?.modelName ? `${parsed.providerId}/${parsed.modelName}` : null;
}

export function setPendingComparePreselect(modelId: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(COMPARE_PRESELECT_KEY, modelId);
  } catch {
    // Storage unavailable: the page still opens, just without the preselected model.
  }
}

export function consumePendingComparePreselect(): string | null {
  if (typeof window === "undefined") return null;
  try {
    const value = window.sessionStorage.getItem(COMPARE_PRESELECT_KEY);
    window.sessionStorage.removeItem(COMPARE_PRESELECT_KEY);
    return value?.trim() || null;
  } catch {
    return null;
  }
}

const COMPARE_PAIR_KEY = "orvlet-settings-compare-pair-intent";
const COMPARE_PAIR_MAX_AGE_MS = 60_000;
export interface PendingComparePair {
  readonly models: readonly string[];
  readonly mode: "side-by-side" | "blind";
}

/** Studio's "Check or compare models": two models and the mode, handed to the Compare models page once. */
export function setPendingComparePair(pair: PendingComparePair): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.setItem(COMPARE_PAIR_KEY, JSON.stringify({ ...pair, at: Date.now() }));
  } catch {
    // Storage unavailable: the page still opens, just without the chosen models.
  }
}

/**
 * The waiting pair, without removing it: a render that React discards and retries must find it again. The page clears it with
 * `clearPendingComparePair` once it has applied it; a pair older than a minute is ignored.
 */
export function peekPendingComparePair(): PendingComparePair | null {
  if (typeof window === "undefined") return null;
  try {
    const parsed = JSON.parse(window.sessionStorage.getItem(COMPARE_PAIR_KEY) ?? "null") as { models?: unknown; mode?: unknown; at?: unknown } | null;
    if (!parsed || !Array.isArray(parsed.models) || parsed.models.some((model) => typeof model !== "string")) return null;
    if (parsed.mode !== "side-by-side" && parsed.mode !== "blind") return null;
    if (typeof parsed.at !== "number" || Date.now() - parsed.at > COMPARE_PAIR_MAX_AGE_MS) return null;
    return { models: parsed.models as string[], mode: parsed.mode };
  } catch {
    return null;
  }
}

export function clearPendingComparePair(): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(COMPARE_PAIR_KEY);
  } catch {
    // Nothing to clear.
  }
}
