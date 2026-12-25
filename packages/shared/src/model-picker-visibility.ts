// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Hidden and pinned models of the model picker (specs/model-picker-visibility.md), stored as the
// `modelPickerVisibility` application setting. Pure; the picker and Settings apply it.
import { z } from "zod";

export const MODEL_PICKER_VISIBILITY_MAX_REFS = 2_000;

const modelRefSchema = z.object({ providerId: z.string().min(1).max(200), modelId: z.string().min(1).max(500) }).strict();
export type ModelPickerRef = z.infer<typeof modelRefSchema>;

export const modelPickerVisibilitySettingSchema = z
  .object({
    hidden: z.array(modelRefSchema).max(MODEL_PICKER_VISIBILITY_MAX_REFS).optional(),
    pinned: z.array(modelRefSchema).max(MODEL_PICKER_VISIBILITY_MAX_REFS).optional(),
  })
  .strict();

export interface ModelPickerVisibility {
  hidden: ModelPickerRef[];
  pinned: ModelPickerRef[];
}

export function modelRefKey(ref: ModelPickerRef): string {
  return `${ref.providerId}\u0000${ref.modelId}`;
}

function normalizeRefs(value: unknown): ModelPickerRef[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const refs: ModelPickerRef[] = [];
  for (const entry of value) {
    const parsed = modelRefSchema.safeParse(entry);
    if (!parsed.success) continue;
    const key = modelRefKey(parsed.data);
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push(parsed.data);
    if (refs.length >= MODEL_PICKER_VISIBILITY_MAX_REFS) break;
  }
  return refs;
}

/** Reads any stored value; damaged entries are dropped and a damaged value reads as nothing hidden or pinned. */
export function normalizeModelPickerVisibility(value: unknown): ModelPickerVisibility {
  const record = value && typeof value === "object" ? (value as { hidden?: unknown; pinned?: unknown }) : {};
  return { hidden: normalizeRefs(record.hidden), pinned: normalizeRefs(record.pinned) };
}

export function isModelHidden(visibility: ModelPickerVisibility, ref: ModelPickerRef): boolean {
  const key = modelRefKey(ref);
  return visibility.hidden.some((entry) => modelRefKey(entry) === key);
}

export function isModelPinned(visibility: ModelPickerVisibility, ref: ModelPickerRef): boolean {
  const key = modelRefKey(ref);
  return visibility.pinned.some((entry) => modelRefKey(entry) === key);
}

function toggled(list: readonly ModelPickerRef[], ref: ModelPickerRef, on: boolean): ModelPickerRef[] {
  const key = modelRefKey(ref);
  const without = list.filter((entry) => modelRefKey(entry) !== key);
  return on ? [...without, ref] : without;
}

export function setModelHidden(visibility: ModelPickerVisibility, ref: ModelPickerRef, hidden: boolean): ModelPickerVisibility {
  return { ...visibility, hidden: toggled(visibility.hidden, ref, hidden) };
}

export function setModelPinned(visibility: ModelPickerVisibility, ref: ModelPickerRef, pinned: boolean): ModelPickerVisibility {
  return { ...visibility, pinned: toggled(visibility.pinned, ref, pinned) };
}

/** The value written to settings: empty lists are left out, and nothing at all when both are empty. */
export function modelPickerVisibilityToSetting(visibility: ModelPickerVisibility): z.infer<typeof modelPickerVisibilitySettingSchema> | undefined {
  if (visibility.hidden.length === 0 && visibility.pinned.length === 0) return undefined;
  return {
    ...(visibility.hidden.length > 0 ? { hidden: visibility.hidden } : {}),
    ...(visibility.pinned.length > 0 ? { pinned: visibility.pinned } : {}),
  };
}
