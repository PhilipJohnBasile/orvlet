// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Model picker model (specs/model-picker-visibility.md, row 2081): hidden and pinned models, the search
// filter with provider match counts, and "model plus level" typing such as "opus high". Pure; the
// picker, the composer toolbar and Settings use it.
import { isModelHidden, isModelPinned, type ModelPickerRef, type ModelPickerVisibility } from "@orvlet/shared/model-picker-visibility";
import type { ModelSelectGroup, ModelSelectGroupItem } from "@/ModelConfigSelect.js";
import { decodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";

export const TYPED_MODEL_VALUE_PREFIX = "typed:";
const TYPED_SEPARATOR = "\u0000";
const MAX_TYPED_SELECTIONS = 5;

/** The provider and model an item of the picker stands for, or null for a value without one. */
export function modelItemRef(item: Pick<ModelSelectGroupItem, "value">): ModelPickerRef | null {
  const decoded = decodeCustomModelValue(item.value);
  return decoded?.providerId && decoded.modelName ? { providerId: decoded.providerId, modelId: decoded.modelName } : null;
}

/**
 * Hidden models leave every group (the current selection stays, so the trigger never loses its model);
 * pinned models come first inside their group, in the order they were pinned. Empty groups are dropped.
 */
export function applyModelPickerVisibility(
  groups: readonly ModelSelectGroup[],
  visibility: ModelPickerVisibility,
  currentValue: string,
): ModelSelectGroup[] {
  const pinOrder = new Map(visibility.pinned.map((ref, index) => [`${ref.providerId}\u0000${ref.modelId}`, index]));
  const result: ModelSelectGroup[] = [];
  for (const group of groups) {
    const kept = group.items.filter((item) => {
      if (item.value === currentValue) return true;
      const ref = modelItemRef(item);
      return !ref || !isModelHidden(visibility, ref);
    });
    if (kept.length === 0) continue;
    const rank = (item: ModelSelectGroupItem) => {
      const ref = modelItemRef(item);
      return ref ? (pinOrder.get(`${ref.providerId}\u0000${ref.modelId}`) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;
    };
    const sorted = [...kept]
      .map((item, index) => ({ item, index, rank: rank(item) }))
      .sort((left, right) => left.rank - right.rank || left.index - right.index)
      .map((entry) => entry.item);
    result.push({ ...group, items: sorted });
  }
  return result;
}

/** True when a recent entry is not hidden (the current selection is never hidden). */
export function isRecentVisible(
  entry: { providerId: string; modelId: string },
  visibility: ModelPickerVisibility,
  currentRef: ModelPickerRef | null,
): boolean {
  if (currentRef && currentRef.providerId === entry.providerId && currentRef.modelId === entry.modelId) return true;
  return !isModelHidden(visibility, entry);
}

export function isItemPinned(item: Pick<ModelSelectGroupItem, "value">, visibility: ModelPickerVisibility): boolean {
  const ref = modelItemRef(item);
  return Boolean(ref && isModelPinned(visibility, ref));
}

function tokensOf(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/u).filter(Boolean);
}

export interface SearchedGroup {
  group: ModelSelectGroup;
  /** Matching items, in the group's order. */
  items: ModelSelectGroupItem[];
  matchCount: number;
}

/** Groups whose items match every word of the query (model name, id or provider name), with counts. */
export function searchModelGroups(groups: readonly ModelSelectGroup[], query: string): SearchedGroup[] {
  const tokens = tokensOf(query);
  if (tokens.length === 0) return [];
  const result: SearchedGroup[] = [];
  for (const group of groups) {
    const items = group.items.filter((item) => {
      const haystack = `${item.name} ${item.title ?? ""} ${item.value} ${group.label}`.toLowerCase();
      return tokens.every((token) => haystack.includes(token));
    });
    if (items.length > 0) result.push({ group, items, matchCount: items.length });
  }
  return result;
}

export interface TypedModelSelection {
  /** Picker value: `typed:<model value>\0<level>`. */
  value: string;
  modelValue: string;
  level: string;
  /** Display name of the model. */
  name: string;
}

export function encodeTypedModelValue(modelValue: string, level: string): string {
  return `${TYPED_MODEL_VALUE_PREFIX}${modelValue}${TYPED_SEPARATOR}${level}`;
}

export function decodeTypedModelValue(value: string): { modelValue: string; level: string } | null {
  if (!value.startsWith(TYPED_MODEL_VALUE_PREFIX)) return null;
  const rest = value.slice(TYPED_MODEL_VALUE_PREFIX.length);
  const at = rest.lastIndexOf(TYPED_SEPARATOR);
  if (at <= 0 || at === rest.length - 1) return null;
  return { modelValue: rest.slice(0, at), level: rest.slice(at + 1) };
}

/**
 * "opus high": the last word is a level the model declares, the words before it name models. One entry per
 * matching model, so the user picks the model and the level in one step.
 */
export function parseTypedModelSelections(
  groups: readonly ModelSelectGroup[],
  query: string,
  levelsFor: (ref: ModelPickerRef) => readonly string[],
): TypedModelSelection[] {
  const tokens = tokensOf(query);
  if (tokens.length < 2) return [];
  const levelWord = tokens[tokens.length - 1]!;
  const modelTokens = tokens.slice(0, -1);
  const result: TypedModelSelection[] = [];
  for (const group of groups) {
    for (const item of group.items) {
      const ref = modelItemRef(item);
      if (!ref) continue;
      const haystack = `${item.name} ${item.title ?? ""} ${item.value} ${group.label}`.toLowerCase();
      if (!modelTokens.every((token) => haystack.includes(token))) continue;
      const levels = levelsFor(ref).filter((level) => level !== "default");
      const exact = levels.find((level) => level.toLowerCase() === levelWord);
      const prefixed = levels.filter((level) => level.toLowerCase().startsWith(levelWord));
      const level = exact ?? (levelWord.length >= 2 && prefixed.length === 1 ? prefixed[0] : undefined);
      if (!level) continue;
      result.push({ value: encodeTypedModelValue(item.value, level), modelValue: item.value, level, name: item.name });
      if (result.length >= MAX_TYPED_SELECTIONS) return result;
    }
  }
  return result;
}
