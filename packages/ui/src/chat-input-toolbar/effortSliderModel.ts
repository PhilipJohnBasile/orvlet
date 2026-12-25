// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Effort slider model (specs/effort-slider.md, row 2103): the model's declared reasoning levels as slider
// stops, which of them are costly, and the bars that show the level at a glance. Pure.
import { isNoThoughtLevel } from "@/chat-input-toolbar/thoughtLevelOptions.js";

export interface EffortLevelEntry {
  value: string;
  label: string;
}

export interface EffortStop {
  value: string;
  label: string;
  /** True for the costliest levels: they get the warm tone and the cost caption. */
  costly: boolean;
}

const ALWAYS_COSTLY = /^(?:x-?high|extra[-_ ]?high|max|ultra)$/iu;

/**
 * The levels in the order the model declares them. A level is costly when it is named xhigh, extra high, max
 * or ultra, or when it is the top level of a scale with at least three thinking levels.
 */
export function buildEffortStops(entries: readonly EffortLevelEntry[]): EffortStop[] {
  const thinking = entries.filter((entry) => !isNoThoughtLevel({ value: entry.value, name: entry.label }));
  const top = thinking.length >= 3 ? thinking[thinking.length - 1]?.value : undefined;
  return entries.map((entry) => ({
    value: entry.value,
    label: entry.label,
    costly: !isNoThoughtLevel({ value: entry.value, name: entry.label }) && (ALWAYS_COSTLY.test(entry.value.trim()) || entry.value === top),
  }));
}

export function stopIndexOf(stops: readonly EffortStop[], value: string): number {
  return stops.findIndex((stop) => stop.value === value);
}

/** Bars lit out of the thinking levels: 0 for off, unknown or a missing selection. */
export function effortBars(stops: readonly EffortStop[], value: string): { lit: number; total: number } {
  const thinking = stops.filter((stop) => !isNoThoughtLevel({ value: stop.value, name: stop.label }));
  const index = thinking.findIndex((stop) => stop.value === value);
  return { lit: index + 1, total: thinking.length };
}

/** The value Reset to default selects: the model's declared default when it is one of the stops, else "default". */
export function resetValue(stops: readonly EffortStop[], modelDefault: string | undefined): string | undefined {
  if (modelDefault && stops.some((stop) => stop.value === modelDefault)) return modelDefault;
  return stops.find((stop) => stop.value === "default")?.value;
}
