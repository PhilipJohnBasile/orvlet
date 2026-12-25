// Terminal UI preferences (specs/tui.md): the in-memory shape the TUI works with. The CLI owns the
// file (`~/.orvlet/cli/tui.json`), validates it and passes the result in; preference commands return
// changes in their result. Pure.
import {
  DEFAULT_TUI_STATUS_LINE,
  DEFAULT_TUI_TERMINAL_TITLE,
  DEFAULT_TUI_LOOK,
  DEFAULT_TUI_SEASONAL_THEME,
  DEFAULT_TUI_COMMAND_OUTPUT,
  DEFAULT_TUI_SCROLL_SPEED,
  type TuiCommandOutputLevel,
  type TuiLeaderPreference,
  type TuiLook,
  type TuiSeasonalTheme,
  type TuiPetPreference,
  type TuiNotificationMethod,
  type TuiNotificationWhen,
  type TuiPreferencesInput,
  type TuiStatusLineItem,
  type TuiStatusLineScript,
  type TuiSyntaxTheme,
  type TuiTerminalTitleItem,
} from "@orvlet/contracts";
import { DEFAULT_TUI_KEYMAP, resolveTuiKeymap, type TuiKeymap } from "./app-keymap.js";
import { DEFAULT_TUI_LEADER, resolveTuiLeader, type ResolvedTuiLeader } from "./app-leader.js";

// The values themselves are a contract between the CLI (which owns the file) and the TUI.
export {
  DEFAULT_TUI_STATUS_LINE,
  DEFAULT_TUI_TERMINAL_TITLE,
  TUI_COMMAND_OUTPUT_LEVELS,
  TUI_LOOKS,
  TUI_NOTIFICATION_METHODS,
  TUI_NOTIFICATION_WHEN,
  TUI_STATUS_LINE_ITEMS,
  TUI_SYNTAX_THEMES,
  TUI_TERMINAL_TITLE_ITEMS,
  type TuiLook,
  type TuiNotificationMethod,
  type TuiNotificationWhen,
  type TuiPreferencesInput,
  type TuiStatusLineItem,
  type TuiSyntaxTheme,
  type TuiSyntaxThemeName,
  type TuiTerminalTitleItem,
} from "@orvlet/contracts";

export interface TuiPreferences {
  statusLine: readonly TuiStatusLineItem[];
  statusLineScript: TuiStatusLineScript;
  terminalTitle: readonly TuiTerminalTitleItem[];
  vimMode: boolean;
  keymap: TuiKeymap;
  notifications: { method: TuiNotificationMethod; when: TuiNotificationWhen };
  syntaxTheme: TuiSyntaxTheme;
  /** Chrome look (specs/tui-retro-look.md). */
  look: TuiLook;
  /** Seasonal or holiday palette: off (default), auto by local date, or one theme id. */
  seasonalTheme: TuiSeasonalTheme;
  /** How much of each command's output the transcript shows (specs/tui-v537-cli-refresh.md). */
  commandOutput: TuiCommandOutputLevel;
  /** Mouse-wheel and trackpad scroll speed multiplier of the transcript. */
  scrollSpeed: number;
  /** The external editor also shows the agent's last response as commented-out lines (row 1933). */
  editorLastResponse: boolean;
  /** specs/tui-v508-terminal-additions.md */
  rawScrollback: boolean;
  screenReader: boolean;
  reducedMotion: boolean;
  leaderPreference: TuiLeaderPreference;
  /** The leader resolved against the keymap; null when off or in conflict. */
  leader: ResolvedTuiLeader | null;
  pet: TuiPetPreference;
}

const DEFAULT_LEADER_RESOLUTION = resolveTuiLeader(DEFAULT_TUI_LEADER, DEFAULT_TUI_KEYMAP).leader;

export const DEFAULT_TUI_PREFERENCES: TuiPreferences = {
  statusLine: DEFAULT_TUI_STATUS_LINE,
  statusLineScript: null,
  terminalTitle: DEFAULT_TUI_TERMINAL_TITLE,
  vimMode: false,
  keymap: DEFAULT_TUI_KEYMAP,
  notifications: { method: "auto", when: "unfocused" },
  syntaxTheme: "auto",
  look: DEFAULT_TUI_LOOK,
  seasonalTheme: DEFAULT_TUI_SEASONAL_THEME,
  commandOutput: DEFAULT_TUI_COMMAND_OUTPUT,
  scrollSpeed: DEFAULT_TUI_SCROLL_SPEED,
  editorLastResponse: false,
  rawScrollback: false,
  screenReader: false,
  reducedMotion: false,
  leaderPreference: DEFAULT_TUI_LEADER,
  leader: DEFAULT_LEADER_RESOLUTION,
  pet: { name: "off" },
};

/** Resolves the input over the defaults; `problems` are shown in the status bar. */
export function resolveTuiPreferences(input: TuiPreferencesInput | undefined): {
  preferences: TuiPreferences;
  problems: string[];
} {
  const keymap = resolveTuiKeymap(input?.keymap);
  const preferences = applyTuiPreferenceChanges(
    DEFAULT_TUI_PREFERENCES,
    { ...input, keymap: undefined },
    keymap.keymap,
  );
  const leader = resolveTuiLeader(preferences.leaderPreference, keymap.keymap);
  return {
    preferences,
    problems: [keymap.problem, leader.problem].filter((problem): problem is string => Boolean(problem)),
  };
}

/** Applies a preference command's changes (the keymap is only changed from the file). */
export function applyTuiPreferenceChanges(
  current: TuiPreferences,
  changes: TuiPreferencesInput | undefined,
  keymap: TuiKeymap = current.keymap,
): TuiPreferences {
  const leaderPreference = changes?.leader ?? current.leaderPreference;
  return {
    statusLine: changes?.statusLine ?? current.statusLine,
    statusLineScript: changes?.statusLineScript === undefined ? current.statusLineScript : changes.statusLineScript,
    terminalTitle: changes?.terminalTitle ?? current.terminalTitle,
    vimMode: changes?.vimMode ?? current.vimMode,
    keymap,
    notifications: {
      method: changes?.notifications?.method ?? current.notifications.method,
      when: changes?.notifications?.when ?? current.notifications.when,
    },
    syntaxTheme: changes?.syntaxTheme ?? current.syntaxTheme,
    look: changes?.look ?? current.look,
    seasonalTheme: changes?.seasonalTheme ?? current.seasonalTheme,
    commandOutput: changes?.commandOutput ?? current.commandOutput,
    scrollSpeed: changes?.scrollSpeed ?? current.scrollSpeed,
    editorLastResponse: changes?.editorLastResponse ?? current.editorLastResponse,
    rawScrollback: changes?.rawScrollback ?? current.rawScrollback,
    screenReader: changes?.screenReader ?? current.screenReader,
    reducedMotion: changes?.reducedMotion ?? current.reducedMotion,
    leaderPreference,
    leader:
      changes?.leader || keymap !== current.keymap
        ? resolveTuiLeader(leaderPreference, keymap).leader
        : current.leader,
    pet: changes?.pet ?? current.pet,
  };
}
