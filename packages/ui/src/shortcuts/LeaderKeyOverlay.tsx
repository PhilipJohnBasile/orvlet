/**
 * The desktop leader key (specs/keyboard-navigation.md, "Leader key", row 1663): the window keydown
 * listener and the hint overlay. One per window, mounted by the app shell. Commands run through the
 * same handlers as their shortcuts (`runAppKeyboardCommand`); nothing is sent or stored.
 */
import { useEffect, useMemo, useRef } from "react";
import { Kbd } from "@/components/ui/kbd.js";
import { toast } from "@/components/ui/toast.js";
import { runAppKeyboardCommand } from "@/hooks/useAppKeyboard.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { announce } from "@/lib/liveAnnouncer.js";
import { isShortcutRecordingActive, matchesShortcutBinding } from "./bindings.js";
import { formatShortcutBindingLabel } from "./label.js";
import {
  formatLeaderSecondKey,
  isModifierOnlyKeyName,
  leaderSecondKeyFromEvent,
  resolveLeader,
  type ResolvedLeader,
} from "./leaderKey.js";
import { useLeaderOverlayStore } from "./leaderOverlayStore.js";

/** The window keydown handling of the leader key; exported for tests. */
export function handleLeaderKeydown(
  event: KeyboardEvent,
  leader: ResolvedLeader,
  run: (commandId: ResolvedLeader["bindings"][string]) => boolean,
  describe: (commandId: ResolvedLeader["bindings"][string]) => string,
): void {
  if (isShortcutRecordingActive()) return;
  const overlay = useLeaderOverlayStore.getState();
  if (!overlay.open) {
    if (!leader.key || event.repeat || event.isComposing) return;
    if (!matchesShortcutBinding(event, leader.key)) return;
    event.preventDefault();
    event.stopPropagation();
    overlay.show(leader.key);
    return;
  }
  if (event.isComposing || isModifierOnlyKeyName(event.key)) return;
  // While the overlay is open every key press is its own.
  event.preventDefault();
  event.stopPropagation();
  if (event.repeat) return;
  if (event.key === "Escape") {
    overlay.close();
    return;
  }
  const char = event.metaKey || event.ctrlKey || event.altKey ? null : leaderSecondKeyFromEvent(event);
  const commandId = char ? leader.bindings[char] : undefined;
  if (!commandId) {
    const shown = char ? formatLeaderSecondKey(char) : event.key.length === 1 ? event.key.toUpperCase() : event.key;
    overlay.setNotice(`No command on ${shown}.`);
    return;
  }
  overlay.close();
  if (!run(commandId)) toast(`${describe(commandId)} is not available here.`);
}

export function LeaderKeyOverlay() {
  const { intl } = useOrvletIntl();
  const { settings } = useSettings();
  const leader = useMemo(
    () => resolveLeader(settings?.shortcutLeader, settings?.shortcutBindings),
    [settings?.shortcutLeader, settings?.shortcutBindings],
  );
  const open = useLeaderOverlayStore((state) => state.open);
  const leaderKey = useLeaderOverlayStore((state) => state.leaderKey);
  const notice = useLeaderOverlayStore((state) => state.notice);
  const close = useLeaderOverlayStore((state) => state.close);
  const describe = (commandId: string) => intl.formatMessage({ id: `settings.shortcuts.command.${commandId}` });
  const stateRef = useRef({ leader, describe });
  stateRef.current = { leader, describe };

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) =>
      handleLeaderKeydown(event, stateRef.current.leader, runAppKeyboardCommand, (id) => stateRef.current.describe(id));
    const onBlur = () => useLeaderOverlayStore.getState().close();
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      useLeaderOverlayStore.getState().close();
    };
  }, []);

  useEffect(() => {
    if (notice) announce(notice);
  }, [notice]);

  // Turning the leader off (or a conflict) while the overlay is open closes it.
  useEffect(() => {
    if (!leader.key && open) close();
  }, [close, leader.key, open]);

  if (!open || !leaderKey) return null;
  const keyLabel = formatShortcutBindingLabel(leaderKey);
  const entries = Object.entries(leader.bindings).sort(([a], [b]) => a.localeCompare(b));
  return (
    <div
      role="dialog"
      aria-label={`Leader key ${keyLabel}`}
      data-testid="leader-key-overlay"
      className="fixed bottom-24 left-1/2 z-50 w-80 max-w-[calc(100vw-32px)] -translate-x-1/2 rounded-xl border border-popover-border bg-menu p-3 text-ui-sm text-foreground shadow-lg"
    >
      <div className="mb-2 flex items-center justify-between gap-2">
        <span className="font-medium">Leader {keyLabel}</span>
        <span className="text-foreground-subtle">Esc to close</span>
      </div>
      {entries.length === 0 ? (
        <p className="text-foreground-subtle">No leader bindings. Add them in Settings → Shortcuts.</p>
      ) : (
        <ul className="grid gap-1" aria-label="Leader bindings">
          {entries.map(([char, commandId]) => (
            <li key={char} className="flex items-center gap-2" data-leader-binding={char}>
              <Kbd>{formatLeaderSecondKey(char)}</Kbd>
              <span className="min-w-0 truncate">{describe(commandId)}</span>
            </li>
          ))}
        </ul>
      )}
      {notice ? (
        <p className="mt-2 text-[var(--color-warning)]" data-testid="leader-key-notice">
          {notice}
        </p>
      ) : null}
    </div>
  );
}
