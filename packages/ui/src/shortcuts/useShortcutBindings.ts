/**
 * Core shortcut React bridge: the sole hook entry point for the binding table and display labels.
 *
 * Data source is useSettings shared state (settings.json); settings page write → update → refresh.
 * All consumers re-compute automatically; no independent store/broadcast channel.
 */
import { useMemo } from "react";
import { type ShortcutCommandId } from "@orvlet/shared";
import { useSettings } from "@/hooks/useSettingService.js";
import { resolveEffectiveShortcutBindings, type EffectiveShortcutBindings } from "./bindings.js";
import { formatShortcutBindingLabel } from "./label.js";

/** Read-only view of currently effective shortcuts (defaults + user overrides merged). */
export function useEffectiveShortcutBindings(): EffectiveShortcutBindings {
  const { settings } = useSettings();
  const overrides = settings?.shortcutBindings;
  return useMemo(() => resolveEffectiveShortcutBindings(overrides), [overrides]);
}

/**
 * Command display label: formatting of the first binding.
 * Unattributed commands (rendered as an empty group) return an empty series rather than the default display — the tooltip key hint must match the actual
 * binding, otherwise after deletion the row still shows the default key but the key no longer responds (the empty set extends the display side).
 * The effective table is built from the full set of the command table; only illegal commandIds lack a binding, and they are also handled as keyless.
 */
export function useShortcutCommandLabel(commandId: ShortcutCommandId): string {
  const effective = useEffectiveShortcutBindings();
  const first = effective[commandId]?.[0] ?? "";
  return first === "" ? "" : formatShortcutBindingLabel(first);
}
