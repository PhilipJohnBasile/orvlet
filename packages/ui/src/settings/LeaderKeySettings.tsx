/**
 * Settings → Shortcuts → Leader key (specs/keyboard-navigation.md, "Leader key", row 1663). Records
 * the leader key, edits the second-key bindings and reports conflicts on save; nothing conflicting
 * is saved.
 */
import { useCallback, useEffect, useMemo, useState } from "react";
import type { ShortcutCommandId } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Kbd } from "@/components/ui/kbd.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { recordShortcutBinding, setShortcutRecordingActive } from "@/shortcuts/bindings.js";
import { formatShortcutBindingLabel } from "@/shortcuts/label.js";
import {
  checkLeaderKeyConflict,
  formatLeaderSecondKey,
  isLeaderSecondKey,
  leaderBindableCommands,
  resolveLeader,
  type LeaderKeyConflict,
} from "@/shortcuts/leaderKey.js";

const FIELD_CLASS = "min-w-0 rounded-md border border-border bg-background px-2 py-1 text-ui-sm text-foreground";

export function describeLeaderConflict(conflict: LeaderKeyConflict, commandLabel: (id: ShortcutCommandId) => string): string {
  const label = formatShortcutBindingLabel(conflict.binding);
  if (conflict.kind === "no-modifier") return "A leader key needs Cmd, Ctrl or Option (Alt).";
  if (conflict.kind === "reserved") return `${label} is reserved.`;
  return `${label} is already bound to ${commandLabel(conflict.ownerCommandId)}.`;
}

export function LeaderKeySettings() {
  const { intl } = useOrvletIntl();
  const { settings, update } = useSettings();
  const platform = usePlatform();
  const stored = settings?.shortcutLeader;
  const overrides = settings?.shortcutBindings;
  const leader = useMemo(() => resolveLeader(stored, overrides), [stored, overrides]);
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [char, setChar] = useState("");
  const [command, setCommand] = useState<ShortcutCommandId>("openSettings");
  const commandLabel = useCallback(
    (id: ShortcutCommandId) => intl.formatMessage({ id: `settings.shortcuts.command.${id}` }),
    [intl],
  );
  const commands = useMemo(
    () => leaderBindableCommands().map((id) => ({ id, label: commandLabel(id) })).sort((a, b) => a.label.localeCompare(b.label)),
    [commandLabel],
  );

  const save = useCallback(
    async (next: { key?: string | null; bindings?: Record<string, string> | undefined }) => {
      const merged: { key?: string | null; bindings?: Record<string, string> } = {
        key: stored?.key ?? null,
        ...(stored?.bindings ? { bindings: stored.bindings } : {}),
      };
      if ("key" in next) merged.key = next.key ?? null;
      if ("bindings" in next) {
        if (next.bindings) merged.bindings = next.bindings;
        else delete merged.bindings;
      }
      try {
        await update({ shortcutLeader: merged });
      } catch (saveError) {
        logger.error("[shortcuts] Could not save the leader key", { error: String(saveError) });
        setError("Could not save the leader key.");
      }
    },
    [stored, update],
  );

  useEffect(() => {
    if (!recording) return;
    setShortcutRecordingActive(true);
    platform.setShortcutRecordingActive?.(true);
    const onKeyDown = (event: KeyboardEvent) => {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        setRecording(false);
        return;
      }
      const result = recordShortcutBinding(event);
      if (result.kind === "pending") return;
      setRecording(false);
      if (result.kind === "invalid") {
        setError("A leader key needs Cmd, Ctrl or Option (Alt).");
        return;
      }
      const conflict = checkLeaderKeyConflict(result.binding, overrides);
      if (conflict) {
        setError(describeLeaderConflict(conflict, commandLabel));
        return;
      }
      setError(null);
      void save({ key: result.binding });
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      setShortcutRecordingActive(false);
      platform.setShortcutRecordingActive?.(false);
    };
  }, [commandLabel, overrides, platform, recording, save]);

  const addBinding = () => {
    const key = char.trim().toLowerCase();
    if (!isLeaderSecondKey(key)) {
      setError("Use one letter or digit as the second key.");
      return;
    }
    const owner = leader.bindings[key];
    if (owner) {
      setError(`${formatLeaderSecondKey(key)} is already bound to ${commandLabel(owner)}.`);
      return;
    }
    setError(null);
    setChar("");
    void save({ bindings: { ...leader.bindings, [key]: command } });
  };

  const removeBinding = (key: string) => {
    const next: Record<string, string> = { ...leader.bindings };
    delete next[key];
    setError(null);
    void save({ bindings: next });
  };

  const storedKey = typeof stored?.key === "string" && stored.key ? stored.key : null;
  const entries = Object.entries(leader.bindings).sort(([a], [b]) => a.localeCompare(b));
  const showBindings = Boolean(leader.key || storedKey);
  return (
    <section className="min-w-0" data-testid="settings-leader-key">
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <div className="flex flex-wrap items-center gap-3 bg-surface px-4 py-2.5">
          <h3 className="text-ui-base font-semibold text-foreground">Leader key</h3>
          <span className="text-ui-sm text-foreground-subtle" data-testid="settings-leader-key-value">
            {recording ? "Press a key combination… (Esc cancels)" : leader.key ? formatShortcutBindingLabel(leader.key) : "Off"}
          </span>
          <div className="ml-auto flex gap-2">
            <Button variant="outline" size="sm" onClick={() => { setError(null); setRecording(true); }} data-testid="settings-leader-key-record">
              Set leader key
            </Button>
            {storedKey ? (
              <Button variant="outline" size="sm" onClick={() => { setError(null); void save({ key: null }); }} data-testid="settings-leader-key-off">
                Turn off
              </Button>
            ) : null}
          </div>
        </div>
        <div className="space-y-3 border-t border-border px-4 py-3 text-ui-sm">
          <p className="text-foreground-subtle">
            Press the leader key, then a second key to run its command. A list of the second keys stays open until you choose one or press Esc.
          </p>
          {leader.conflict ? (
            <p className="text-[var(--color-warning)]" data-testid="settings-leader-key-conflict">
              Leader key off: {describeLeaderConflict(leader.conflict, commandLabel)}
            </p>
          ) : null}
          {error ? (
            <p role="alert" className="text-[var(--color-warning)]" data-testid="settings-leader-key-error">
              {error}
            </p>
          ) : null}
          {showBindings ? (
            <>
              <ul className="grid gap-1" aria-label="Leader bindings">
                {entries.map(([key, id]) => (
                  <li key={key} className="flex items-center gap-2" data-leader-binding={key}>
                    <Kbd>{formatLeaderSecondKey(key)}</Kbd>
                    <span className="min-w-0 flex-1 truncate">{commandLabel(id)}</span>
                    <Button variant="ghost" size="sm" onClick={() => removeBinding(key)} aria-label={`Remove leader binding ${formatLeaderSecondKey(key)}`}>
                      Remove
                    </Button>
                  </li>
                ))}
              </ul>
              <div className="flex flex-wrap items-center gap-2">
                <label htmlFor="leader-second-key" className="text-ui-sm text-foreground-subtle">
                  Second key
                </label>
                <input
                  id="leader-second-key"
                  className={`${FIELD_CLASS} w-12 text-center`}
                  value={char}
                  maxLength={1}
                  placeholder="Key"
                  aria-label="Second key"
                  data-testid="settings-leader-key-char"
                  onChange={(event) => setChar(event.target.value)}
                />
                <Select value={command} onValueChange={(value) => setCommand(value as ShortcutCommandId)}>
                  <SelectTrigger className={FIELD_CLASS} aria-label="Command" data-testid="settings-leader-key-command">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {commands.map((entry) => (
                      <SelectItem key={entry.id} value={entry.id}>
                        {entry.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Button variant="outline" size="sm" onClick={addBinding} data-testid="settings-leader-key-add">
                  Add binding
                </Button>
                {stored?.bindings ? (
                  <Button variant="ghost" size="sm" onClick={() => { setError(null); void save({ bindings: undefined }); }}>
                    Restore default bindings
                  </Button>
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </section>
  );
}
