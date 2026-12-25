// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The one place a Settings page save reports its failure (specs/settings-structure.md, "Saving settings").
import { toast } from "@/components/ui/toast.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import { describeSettingsSaveError, SettingsSaveError, type FormatMessage } from "@/settings/settingsTextDraft.js";

/** Where a failed save is reported: a toast (switches, choices), the field (text rows), or both. */
export type SettingsSaveSurface = "toast" | "field" | "toastAndField";

export type SettingsSaveResult<T> = { ok: true; value: T } | { ok: false; message: string };

/**
 * Runs one Settings page save. A failure is logged (the message only, never the value) and reported
 * once on the requested surface: `toast` resolves with `{ ok: false }` so a `void` call site never
 * leaks a rejection; `field` and `toastAndField` reject with a `SettingsSaveError` the caller shows.
 */
export async function runSettingsSave<T>(options: {
  operation: () => Promise<T>;
  formatMessage: FormatMessage;
  surface?: SettingsSaveSurface;
  notify?: (message: string) => void;
  log?: (...args: unknown[]) => void;
}): Promise<SettingsSaveResult<T>> {
  const {
    operation,
    formatMessage,
    surface = "toast",
    notify = (message: string) => toast(message, { variant: "warning", durationMs: 8000 }),
    log = logger.error,
  } = options;
  try {
    return { ok: true, value: await operation() };
  } catch (error) {
    const message = describeSettingsSaveError(error, formatMessage);
    log("[settings] save failed:", getErrorMessage(error));
    if (surface !== "field") notify(message);
    if (surface !== "toast") throw new SettingsSaveError(message, { cause: error });
    return { ok: false, message };
  }
}
