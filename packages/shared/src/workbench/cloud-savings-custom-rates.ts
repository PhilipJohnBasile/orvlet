// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Pure rate-card definitions and validation helpers for user-editable custom USD/1M cloud savings rates (#3411, #3467).

export interface CloudModelRateCard {
  readonly id: string;
  readonly label: string;
  readonly inputUsdPer1M: number;
  readonly cachedInputUsdPer1M: number;
  readonly outputUsdPer1M: number;
}

export const DEFAULT_CLOUD_REFERENCE_RATE_CARDS: readonly CloudModelRateCard[] = [
  { id: "frontier-coding-flagship", label: "Frontier Coding Flagship (static estimate)", inputUsdPer1M: 15.0, cachedInputUsdPer1M: 1.5, outputUsdPer1M: 75.0 },
  { id: "balanced-cloud-coder", label: "Balanced Cloud Coder (static estimate)", inputUsdPer1M: 3.0, cachedInputUsdPer1M: 0.3, outputUsdPer1M: 15.0 },
  { id: "fast-cloud-mini", label: "Fast Cloud Mini (static estimate)", inputUsdPer1M: 0.8, cachedInputUsdPer1M: 0.08, outputUsdPer1M: 4.0 },
];

export const CUSTOM_CLOUD_RATE_CARD_ID = "custom";
export const MAX_CUSTOM_USD_PER_1M = 10_000;

export interface CloudSavingsCustomRateOverride {
  readonly inputUsdPer1M: number;
  readonly cachedInputUsdPer1M?: number;
  readonly outputUsdPer1M: number;
}

export type ParsedCustomUsdResult =
  | { readonly ok: true; readonly value: number }
  | { readonly ok: false; readonly reason: string };

const clampNonNegative = (value: number): number => (Number.isFinite(value) && value > 0 ? value : 0);
const roundUsd = (value: number): number => Math.round(value * 1_000_000) / 1_000_000;

/** Validates a user-entered USD-per-1M-token price string as a finite non-negative number. */
export function parseCustomUsdPer1M(raw: string): ParsedCustomUsdResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, reason: "Enter a non-negative USD/1M price." };
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(trimmed)) {
    return { ok: false, reason: "Enter a finite non-negative number (for example, 3.50)." };
  }
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return { ok: false, reason: "Price must be a finite number greater than or equal to 0." };
  }
  if (parsed > MAX_CUSTOM_USD_PER_1M) {
    return { ok: false, reason: `Price must not exceed $${MAX_CUSTOM_USD_PER_1M.toLocaleString()}/1M.` };
  }
  return { ok: true, value: Math.round(parsed * 10_000) / 10_000 };
}

/** Builds a CloudModelRateCard from validated custom input/output $/1M USD rates. */
export function buildCustomCloudRateCard(override: CloudSavingsCustomRateOverride): CloudModelRateCard {
  const inputUsdPer1M = clampNonNegative(override.inputUsdPer1M);
  const outputUsdPer1M = clampNonNegative(override.outputUsdPer1M);
  const cachedInputUsdPer1M =
    override.cachedInputUsdPer1M !== undefined &&
    Number.isFinite(override.cachedInputUsdPer1M) &&
    override.cachedInputUsdPer1M >= 0
      ? clampNonNegative(override.cachedInputUsdPer1M)
      : roundUsd(inputUsdPer1M * 0.1);
  return {
    id: CUSTOM_CLOUD_RATE_CARD_ID,
    label: "Custom rate (user estimate)",
    inputUsdPer1M,
    cachedInputUsdPer1M,
    outputUsdPer1M,
  };
}

/** Resolves the active CloudModelRateCard, preferring the validated custom override when selected. */
export function resolveEffectiveCloudRateCard(
  rateCards: readonly CloudModelRateCard[],
  selectedRateCardId: string,
  customOverride?: CloudSavingsCustomRateOverride | null,
): CloudModelRateCard {
  if (selectedRateCardId === CUSTOM_CLOUD_RATE_CARD_ID && customOverride) {
    return buildCustomCloudRateCard(customOverride);
  }
  return (
    rateCards.find((card) => card.id === selectedRateCardId) ??
    rateCards[0] ??
    DEFAULT_CLOUD_REFERENCE_RATE_CARDS[0]!
  );
}
