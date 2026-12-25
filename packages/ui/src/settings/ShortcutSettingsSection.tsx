import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RotateCcw } from "lucide-react";
import {
  getDefaultShortcutBindings,
  type ShortcutCommandId,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialogStore } from "@/store/confirmDialogStore.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  buildShortcutOverridesAfterAppend,
  buildShortcutOverridesAfterSteal,
  buildShortcutOverridesWithBindingAt,
  checkShortcutBindingConflict,
} from "@/shortcuts/conflicts.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import {
  resolveEffectiveShortcutBindings,
  setShortcutRecordingActive,
} from "@/shortcuts/bindings.js";
import { ShortcutBindingRow, type RecordingState } from "./ShortcutBindingRow.js";
import { groupShortcutEntries } from "./shortcutGroups.js";
import { LeaderKeySettings } from "./LeaderKeySettings.js";
import { ShortcutRulesEditor } from "./ShortcutRulesEditor.js";
import { ShortcutSearchBar } from "./ShortcutSearchBar.js";
import { filterShortcutCommands, useShortcutKeySearch } from "./useShortcutKeySearch.js";
import { useShortcutRecording } from "./useShortcutRecording.js";

/**
 * Shortcut settings section: command table, keyboard shortcut recording, and conflict handling.
 * Reads `shortcutBindings` overrides and resolves effective bindings across built-in commands.
 * System-reserved shortcuts are rejected outright; conflicts with internal app commands are surfaced
 * with an explicit confirmation step before overwriting.
 * Single-row multi-binding layout: one command per row with multiple key combinations stacked
 * vertically; each binding can be replaced or removed, additional bindings can be appended,
 * and duplicate bindings on the same command are rejected during recording.
 */
export function ShortcutSettingsSection({ isDesktop = false }: { isDesktop?: boolean }) {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const [query, setQuery] = useState("");
  const [recording, setRecording] = useState<RecordingState | null>(null);
  const keySearch = useShortcutKeySearch();
  const savingRef = useRef(false);

  const overrides = settings?.shortcutBindings;
  const effective = useMemo(() => resolveEffectiveShortcutBindings(overrides), [overrides]);
  const commandLabel = useCallback(
    (commandId: ShortcutCommandId) =>
      intl.formatMessage({ id: `settings.shortcuts.command.${commandId}` }),
    [intl],
  );

  const visibleCommands = useMemo(
    () =>
      filterShortcutCommands({
        query,
        keyBinding: keySearch.binding,
        effective,
        isDesktop,
        commandLabel,
      }),
    [commandLabel, effective, isDesktop, keySearch.binding, query],
  );

  const persistBindings = useCallback(
    async (next: Record<string, string[]>) => {
      if (savingRef.current) {
        return;
      }
      savingRef.current = true;
      try {
        await update({ shortcutBindings: next });
      } catch (error) {
        logger.error("[shortcuts] Failed to save shortcut bindings", { error: String(error) });
      } finally {
        savingRef.current = false;
      }
    },
    [update],
  );

  /** Appends a binding to the command's effective binding list (including when adding the first binding to an empty list). */
  const appendBinding = useCallback(
    (commandId: ShortcutCommandId, binding: string) => {
      void persistBindings(buildShortcutOverridesAfterAppend(overrides, commandId, binding));
    },
    [overrides, persistBindings],
  );

  /** Replaces the binding at `bindingIndex` in the effective binding list, persisting the full updated list as an override. */
  const replaceBindingAt = useCallback(
    (commandId: ShortcutCommandId, bindingIndex: number, binding: string) => {
      void persistBindings(
        buildShortcutOverridesWithBindingAt(overrides, commandId, bindingIndex, binding),
      );
    },
    [overrides, persistBindings],
  );

  /**
   * Confirmed conflict overwrite: writes the recorded binding onto the target command according to the
   * active recording mode (replace at `bindingIndex` or append) and removes the conflicting binding
   * from the previous owner without disturbing the previous owner's remaining bindings.
   */
  const stealBinding = useCallback(
    (commandId: ShortcutCommandId, binding: string) => {
      const next = buildShortcutOverridesAfterSteal(overrides, commandId, binding, {
        mode: recording?.mode,
        bindingIndex: recording?.bindingIndex,
      });
      void persistBindings(next);
    },
    [overrides, persistBindings, recording],
  );

  /** Unbind all shortcuts for this command, overriding defaults with an empty list. */
  const clearAllBindings = useCallback(
    (commandId: ShortcutCommandId) => {
      void persistBindings({ ...overrides, [commandId]: [] });
    },
    [overrides, persistBindings],
  );

  /**
   * Reset command to its default shortcut binding by removing custom override.
   * Warns if default binding conflicts with another command.
   */
  const clearBinding = useCallback(
    (commandId: ShortcutCommandId) => {
      if (overrides?.[commandId] === undefined) {
        return;
      }
      const defaultBinding = getDefaultShortcutBindings(commandId)[0];
      if (defaultBinding) {
        const conflict = checkShortcutBindingConflict(commandId, defaultBinding, overrides, {
          menuChannelReserved: !isDesktop,
        });
        if (conflict?.kind === "occupied" && conflict.ownerCommandId) {
          toast(
            intl.formatMessage(
              { id: "settings.shortcuts.clearConflict" },
              { command: commandLabel(conflict.ownerCommandId) },
            ),
          );
          return;
        }
      }
      const next = { ...overrides };
      delete next[commandId];
      void persistBindings(next);
    },
    [overrides, persistBindings, isDesktop, intl, commandLabel],
  );

  // Reset all shortcuts to defaults (clears all custom overrides with a confirmation modal).
  const requestConfirmation = useConfirmDialogStore((state) => state.requestConfirmation);
  const resetAll = useCallback(async () => {
    if (!overrides || Object.keys(overrides).length === 0) {
      return;
    }
    const confirmed = await requestConfirmation({
      title: intl.formatMessage({ id: "settings.shortcuts.resetAllConfirmTitle" }),
      description: intl.formatMessage({ id: "settings.shortcuts.resetAllConfirmDescription" }),
    });
    if (confirmed) {
      void persistBindings({});
    }
  }, [overrides, persistBindings, requestConfirmation, intl]);

  // Shortcut recording mode: disables regular keyboard shortcut dispatching and menu accelerators
  // so pressed keystrokes are recorded without triggering active commands.
  const keyboardExclusive = recording !== null || keySearch.armed;
  useEffect(() => {
    if (!keyboardExclusive) {
      return;
    }
    setShortcutRecordingActive(true);
    platform.setShortcutRecordingActive?.(true);
    return () => {
      setShortcutRecordingActive(false);
      platform.setShortcutRecordingActive?.(false);
    };
  }, [keyboardExclusive, platform]);

  useShortcutRecording({
    recording,
    setRecording,
    effective,
    overrides,
    isDesktop,
    clearBinding,
    appendBinding,
    replaceBindingAt,
  });

  const recordingCommandId = recording?.commandId ?? null;

  return (
    <div className="space-y-4" data-testid="settings-shortcuts-section">
      <ShortcutSearchBar
        query={query}
        onQueryChange={setQuery}
        keySearch={keySearch}
        // Mutually exclusive with inline shortcut recording: cancel recording before arming key search so both window capture listeners do not compete.
        onArmKeySearch={() => setRecording(null)}
        actions={
          <Button
            variant="outline"
            onClick={resetAll}
            disabled={!overrides || Object.keys(overrides).length === 0}
            data-testid="settings-shortcut-reset-all"
          >
            <RotateCcw className="mr-2 size-4" />
            {intl.formatMessage({ id: "settings.shortcuts.resetAll" })}
          </Button>
        }
      />

      {/* One hairline section per group (DESIGN.md "Shell and pages"). */}
      {groupShortcutEntries(visibleCommands).map((group) => (
        <section key={group.id} className="min-w-0 space-y-2 pt-2 first:pt-0" data-testid={`settings-shortcut-group-${group.id}`}>
          <h3 className="text-ui-lg font-medium text-foreground">{group.label}</h3>
          <div className="divide-y divide-border border-y border-border">
            {group.entries.map((entry) => (
              <ShortcutBindingRow
                key={entry.id}
                entry={entry}
                commandLabel={commandLabel(entry.id)}
                bindings={effective[entry.id] ?? []}
                isOverridden={overrides?.[entry.id] !== undefined}
                isRecording={recordingCommandId === entry.id}
                recording={recording}
                menuChannelUnavailable={entry.channel === "menu" && !isDesktop}
                onRecord={(bindingIndex) => {
                  // Mutually exclusive with armed key search: disarm key search before starting recording so both window capture listeners do not compete.
                  keySearch.disarm();
                  setRecording({
                    commandId: entry.id,
                    mode: "replace",
                    bindingIndex,
                    preview: null,
                    error: null,
                    conflictBinding: null,
                  });
                }}
                onSteal={(binding) => {
                  stealBinding(entry.id, binding);
                  setRecording(null);
                }}
                onClearAll={() => clearAllBindings(entry.id)}
              />
            ))}
          </div>
        </section>
      ))}
      {visibleCommands.length === 0 ? (
        <div
          className="border-y border-border px-4 py-8 text-center text-ui-sm text-foreground-subtle"
          data-testid="settings-shortcut-search-empty"
        >
          {keySearch.binding !== null
            ? intl.formatMessage(
                { id: "settings.shortcuts.keySearchEmpty" },
                { keys: formatShortcutBindingLabel(keySearch.binding) },
              )
            : intl.formatMessage({ id: "settings.shortcuts.searchEmpty" })}
        </div>
      ) : null}

      {/* Power-user leader key and JSON rules editors live below the standard shortcuts. */}
      {query === "" && keySearch.binding === null ? (
        <div className="space-y-4 pt-2">
          <LeaderKeySettings />
          <ShortcutRulesEditor />
        </div>
      ) : null}
    </div>
  );
}
