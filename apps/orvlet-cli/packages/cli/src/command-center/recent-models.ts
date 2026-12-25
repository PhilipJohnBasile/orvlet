// The recent-models quick switcher (ledger row 1851, specs/tui-v537-cli-refresh.md): the CLI keeps the
// last few models the user switched to in `~/.orvlet/cli/tui.json` (`recentModels`, newest first) and
// `/model recent` (the `recentModels` key, Alt+M) offers them as a short selection. Only the TUI has
// the preferences path; other clients simply have no recents.
import { TUI_RECENT_MODELS_LIMIT } from "@orvlet/contracts";
import type { TuiSelection } from "@orvlet/tui";
import { readTuiPreferences, updateTuiPreferences } from "../tui-preferences/file.js";
import type { CommandCenterDeps, CommandCenterModelOption } from "./types.js";

/** Puts `modelId` first in the saved list. A failed write never fails the model switch. */
export async function recordRecentModel(deps: CommandCenterDeps, modelId: string): Promise<void> {
  const path = deps.tuiPreferencesPath;
  if (!path) return;
  try {
    const read = await readTuiPreferences(path);
    const existing = read.status === "ok" ? (read.preferences.recentModels ?? []) : [];
    const next = [modelId, ...existing.filter((id) => id !== modelId)].slice(0, TUI_RECENT_MODELS_LIMIT);
    if (read.status === "invalid") return;
    await updateTuiPreferences(path, { recentModels: next });
  } catch {
    /* Recency is a convenience; the switch itself succeeded. */
  }
}

export async function readRecentModels(deps: CommandCenterDeps): Promise<string[]> {
  if (!deps.tuiPreferencesPath) return [];
  const read = await readTuiPreferences(deps.tuiPreferencesPath);
  return read.status === "ok" ? [...(read.preferences.recentModels ?? [])] : [];
}

/** The selection for `/model recent`, or a plain answer when there is nothing to offer. */
export function recentModelsReply(
  recent: readonly string[],
  options: readonly CommandCenterModelOption[],
  currentModel: string | undefined,
): { response: string; selection?: TuiSelection } {
  const usable = recent
    .map((id) => options.find((option) => `${option.ref.providerId}/${option.ref.modelId}` === id))
    .filter((option): option is CommandCenterModelOption => option !== undefined && !option.disabledReason);
  if (usable.length === 0) {
    return { response: "No recent models yet. Switch with /model and the last few will appear here." };
  }
  return {
    response: "Choose a recent model.",
    selection: {
      emptyMessage: "No recent models.",
      help: "Up/Down choose, Enter switches, Esc cancels",
      items: usable.map((option) => {
        const id = `${option.ref.providerId}/${option.ref.modelId}`;
        return {
          command: `/model ${id}`,
          id,
          primary: id,
          secondary: option.providerLabel ? `${option.label} · ${option.providerLabel}` : option.label,
          ...(id === currentModel ? { meta: "current" } : {}),
        };
      }),
      prompt: "Choose a recent model.",
      title: "Recent Models",
    },
  };
}
