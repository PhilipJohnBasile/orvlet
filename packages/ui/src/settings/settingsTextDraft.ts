// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Free-text settings fields (specs/settings-text-inputs.md): Escape reverts to the saved value;
// Enter or blur saves a valid, changed value once. Pure decisions plus the hook the rows share.
// Also how a failed Settings save is described (specs/settings-structure.md, "Saving settings"); the
// toast-reporting runner is in settingsSave.ts so this module stays free of DOM-rendering imports.
import { useCallback, useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";
import { registerSettingsDraftRevert } from "./settingsEscapeRevert.js";
import { getErrorMessage } from "@/lib/errorMessage.js";

export type FormatMessage = (descriptor: { id: string }, values?: Record<string, string | number>) => string;

/** A save failure already described for the user; a text row shows its message under the field. */
export class SettingsSaveError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SettingsSaveError";
  }
}

/**
 * The settings file could not be read, so the service refused to overwrite it. The class does not
 * survive the RPC boundary, so its stable code and name are checked instead of `instanceof`.
 */
export function isUnreadableSettingsFileError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const candidate = error as { code?: unknown; name?: unknown };
  return candidate.code === "SETTINGS_FILE_UNREADABLE" || candidate.name === "UnreadableSettingsFileError";
}

/** The user-facing reason a settings save failed, with the service's own message. */
export function describeSettingsSaveError(error: unknown, formatMessage: FormatMessage): string {
  const message = getErrorMessage(error);
  if (isUnreadableSettingsFileError(error)) {
    return formatMessage({ id: "settingsTrust.save.unreadableFile" }, { message });
  }
  return message
    ? formatMessage({ id: "settingsTrust.save.failed" }, { message })
    : formatMessage({ id: "settingsTrust.save.failedNoReason" });
}

/** The text a field shows under itself for a failed save. */
export function settingsSaveFailureText(error: unknown, formatMessage: FormatMessage): string {
  return error instanceof SettingsSaveError ? error.message : describeSettingsSaveError(error, formatMessage);
}

export type SettingsTextKeyAction = "revert" | "commit" | "none";

/** Escape reverts and Enter commits; keys during IME composition and Shift+Enter are left alone. */
export function settingsTextKeyAction(event: {
  key: string;
  shiftKey?: boolean;
  isComposing?: boolean;
}): SettingsTextKeyAction {
  if (event.isComposing) return "none";
  if (event.key === "Escape") return "revert";
  if (event.key === "Enter" && !event.shiftKey) return "commit";
  return "none";
}

/**
 * Whether committing would save: the normalized draft must differ from the saved value, be valid,
 * and not be the value already saved or in flight for this draft.
 */
export function shouldCommitSettingsText(input: {
  normalized: string;
  saved: string;
  invalid: string | null;
  handled: string | null;
}): boolean {
  return input.normalized !== input.saved && input.invalid === null && input.handled !== input.normalized;
}

export function useSettingsTextDraft(options: {
  value: string;
  normalize?: (draft: string) => string;
  /** Returns a reason when the normalized draft must not be saved. */
  validate?: (normalized: string) => string | null;
  onSave: (value: string) => Promise<void>;
  /** Turns a rejected save into the text shown under the field. */
  describeError?: (error: unknown) => string;
}) {
  const { value, normalize = (draft: string) => draft.trim(), validate, onSave, describeError = getErrorMessage } = options;
  const [edit, setEdit] = useState<string | null>(null);
  const draft = edit ?? value;
  const revision = useRef(0);
  // Why the last save failed; cleared by typing, a reverted draft, a new saved value or a successful save.
  const [saveError, setSaveError] = useState<string | null>(null);
  // The normalized value already sent (in flight or saved) for the current draft.
  const handledRef = useRef<string | null>(null);
  const previousValue = useRef(value);
  useEffect(() => {
    if (previousValue.current === value) return;
    const before = previousValue.current;
    previousValue.current = value;
    if (edit !== null && normalize(edit) !== before && normalize(edit) !== value) return;
    revision.current++;
    setEdit(null);
    setSaveError(null);
    handledRef.current = null;
  }, [value, edit, normalize]);
  const normalized = normalize(draft);
  const invalid = validate ? validate(normalized) : null;
  const isDirty = normalized !== value;

  const commit = useCallback(async () => {
    if (!shouldCommitSettingsText({ normalized, saved: value, invalid, handled: handledRef.current })) return;
    handledRef.current = normalized;
    const at = revision.current;
    try {
      await onSave(normalized);
      if (at === revision.current) setSaveError(null);
    } catch (error) {
      // A failed save may be retried by the next Enter or blur.
      if (at === revision.current) handledRef.current = null;
      throw error;
    }
  }, [invalid, normalized, onSave, value]);

  /** Saves and never rejects: a failure is kept in `saveError` and also returned. */
  const save = useCallback(async (): Promise<string | null> => {
    const at = revision.current;
    try {
      await commit();
      return null;
    } catch (error) {
      const reason = describeError(error) || String(error);
      if (at === revision.current) setSaveError(reason);
      return reason;
    }
  }, [commit, describeError]);

  const onChange = useCallback((next: string) => {
    handledRef.current = null;
    setSaveError(null);
    revision.current++;
    setEdit(next);
  }, []);

  const revert = useCallback(() => {
    handledRef.current = null;
    setSaveError(null);
    revision.current++;
    setEdit(null);
  }, []);
  const fieldRef = useCallback((field: HTMLInputElement | null) => {
    if (field) return registerSettingsDraftRevert(field, revert);
  }, [revert]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLInputElement>) => {
      const action = settingsTextKeyAction({
        key: event.key,
        shiftKey: event.shiftKey,
        isComposing: event.nativeEvent.isComposing,
      });
      if (action === "revert") {
        // Consumed here so nothing behind the field (a dialog, the page) also reacts to Escape.
        event.preventDefault();
        event.stopPropagation();
        revert();
      } else if (action === "commit") {
        void save();
      }
    },
    [revert, save],
  );

  const onBlur = useCallback((event: FocusEvent<HTMLInputElement>) => {
    if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-settings-file-actions]")) return;
    void save();
  }, [save]);

  return { draft, fieldRef, onChange, onKeyDown, onBlur, isDirty, invalid, saveError, save };
}
