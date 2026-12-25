// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Local-only offline persistence for the per-workspace Harness Tool-Surface Preset selection
 * (row #3428, specs/aa-coding-agent-eval-and-harness-presets.md).
 * Keyed strictly by canonical workspace key (`workspaceIdentity?.trim() || workspacePath`).
 */
import {
  HARNESS_TOOL_SURFACE_PRESETS,
  type HarnessToolSurfacePresetId,
} from "@orvlet/shared/cli-and-ops/harness-presets-and-telemetry";

const STORAGE_KEY = "orvlet.workbenchCouncil.harnessPreset.v1";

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

function isHarnessPresetId(value: unknown): value is HarnessToolSurfacePresetId {
  return typeof value === "string" && Object.hasOwn(HARNESS_TOOL_SURFACE_PRESETS, value);
}

function readAllEntries(): Record<string, HarnessToolSurfacePresetId> {
  const storage = getStorage();
  if (!storage) return {};
  try {
    const raw = storage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    const result: Record<string, HarnessToolSurfacePresetId> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (key.trim() && isHarnessPresetId(value)) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

export function readPersistedHarnessPreset(workspaceKey: string): HarnessToolSurfacePresetId | undefined {
  const key = workspaceKey.trim();
  if (!key) return undefined;
  return readAllEntries()[key];
}

export function writePersistedHarnessPreset(
  workspaceKey: string,
  presetId: HarnessToolSurfacePresetId,
): void {
  const key = workspaceKey.trim();
  if (!key || !isHarnessPresetId(presetId)) return;
  const storage = getStorage();
  if (!storage) return;
  try {
    const entries = readAllEntries();
    entries[key] = presetId;
    storage.setItem(STORAGE_KEY, JSON.stringify(entries));
  } catch {
    // Keep in-memory preset selection working if storage is restricted or full.
  }
}

export function clearPersistedHarnessPresets(): void {
  const storage = getStorage();
  if (!storage) return;
  try {
    storage.removeItem(STORAGE_KEY);
  } catch {
    // Ignore storage cleanup errors.
  }
}
