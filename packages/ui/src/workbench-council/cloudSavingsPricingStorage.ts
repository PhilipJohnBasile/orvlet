// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local-only offline persistence for the Local Cloud-Savings Meter rate-card selection and custom
 * USD/1M pricing overrides (row #3467, specs/council-cpu-workbench-differentiators.md).
 * Stored in localStorage keyed by canonical workspace key (`workspaceIdentity?.trim() || workspacePath`).
 */
import {
  MAX_CUSTOM_USD_PER_1M,
  type CloudSavingsCustomRateOverride,
} from "@orvlet/shared/workbench/zero-egress-and-savings";

const STORAGE_KEY = "orvlet.workbenchCouncil.cloudSavingsPricing.v1";

export interface PersistedCloudSavingsPricing {
  readonly selectedRateCardId: string;
  readonly customRateOverride: CloudSavingsCustomRateOverride | null;
}

function getStorage(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage && typeof window.localStorage.getItem === "function") {
      return window.localStorage;
    }
    const candidate = globalThis.localStorage;
    return candidate && typeof candidate.getItem === "function" ? candidate : null;
  } catch {
    return null;
  }
}

function isValidRateNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_CUSTOM_USD_PER_1M;
}

function normalizeOverride(raw: unknown): CloudSavingsCustomRateOverride | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  if (!isValidRateNumber(record.inputUsdPer1M) || !isValidRateNumber(record.outputUsdPer1M)) {
    return null;
  }
  const cached = isValidRateNumber(record.cachedInputUsdPer1M) ? record.cachedInputUsdPer1M : undefined;
  return {
    inputUsdPer1M: record.inputUsdPer1M,
    ...(cached !== undefined ? { cachedInputUsdPer1M: cached } : {}),
    outputUsdPer1M: record.outputUsdPer1M,
  };
}

function readAllEntries(): Record<string, PersistedCloudSavingsPricing> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, PersistedCloudSavingsPricing> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!key.trim() || !value || typeof value !== "object") continue;
      const entry = value as Record<string, unknown>;
      if (typeof entry.selectedRateCardId !== "string" || !entry.selectedRateCardId.trim()) continue;
      result[key] = {
        selectedRateCardId: entry.selectedRateCardId.trim(),
        customRateOverride: normalizeOverride(entry.customRateOverride),
      };
    }
    return result;
  } catch {
    return {};
  }
}

export function readPersistedCloudSavingsPricing(workspaceKey: string): PersistedCloudSavingsPricing | null {
  const key = workspaceKey.trim();
  if (!key) return null;
  return readAllEntries()[key] ?? null;
}

export function writePersistedCloudSavingsPricing(
  workspaceKey: string,
  pricing: PersistedCloudSavingsPricing,
): void {
  const key = workspaceKey.trim();
  if (!key) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    const entries = readAllEntries();
    entries[key] = {
      selectedRateCardId: pricing.selectedRateCardId,
      customRateOverride: normalizeOverride(pricing.customRateOverride),
    };
    storage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Keep in-memory pricing working if localStorage is restricted or full.
  }
}

export function clearPersistedCloudSavingsPricing(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage cleanup errors.
  }
}
