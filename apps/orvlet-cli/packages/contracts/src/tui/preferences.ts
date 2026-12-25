// Terminal UI preferences (specs/tui.md): the values the CLI validates in `~/.orvlet/cli/tui.json`
// and passes to the TUI, and that preference commands return. Shared by the CLI (which owns the
// file) and the TUI (which owns the running screen's state). Pure constants and types.
import { SEASONAL_THEME_IDS } from "@orvlet/shared/seasonal-themes";
import type { TuiWarningsState } from "./warnings.js";

export const TUI_STATUS_LINE_ITEMS = [
  "model",
  "effort",
  "mode",
  "context",
  "cost",
  "branch",
  "pr",
  "changes",
  "speed",
] as const;
export type TuiStatusLineItem = (typeof TUI_STATUS_LINE_ITEMS)[number];
export const DEFAULT_TUI_STATUS_LINE: readonly TuiStatusLineItem[] = ["model", "effort"];

/**
 * Git facts for the `branch`, `pr` and `changes` status line items (specs/tui.md, "Status line").
 * The CLI reads them from this checkout and, for `pr`, from the user's own GitHub CLI.
 */
export interface TuiGitStatus {
  branch?: string;
  /** The checkout compared with the branch's base (merge-base with the upstream or default branch). */
  changes?: { files: number; added: number; removed: number };
  pullRequest?: {
    number: number;
    state: "open" | "draft" | "merged" | "closed";
    checks?: "passing" | "failing" | "pending";
    review?: "approved" | "changes-requested" | "review-required";
  };
}

/** `pullRequest: false` skips the GitHub lookup (the `pr` item is not shown). Never retried by the caller. */
export type TuiGitStatusLoader = (
  request: { pullRequest: boolean },
  signal: AbortSignal,
) => Promise<TuiGitStatus>;

/** Explicit local executable and exact arguments; null disables execution. */
export type TuiStatusLineScript = readonly [string, ...string[]] | null;

/** Only these fields cross the status-script stdin boundary. No conversation content is included. */
export interface TuiStatusLineScriptInput {
  version: 1;
  workspaceDirectory: string;
  model: string;
  effort: string;
  mode?: string;
  busy: boolean;
  approvalsWaiting: number;
  contextUsed?: number;
  contextWindow?: number;
  sessionCost?: number;
  branch?: string;
}

export type TuiStatusLineScriptResult =
  | { status: "ok"; text: string }
  | { status: "cancelled" }
  | { status: "error"; reason: string };

export type TuiStatusLineScriptRunner = (
  argv: Exclude<TuiStatusLineScript, null>,
  input: TuiStatusLineScriptInput,
  signal: AbortSignal,
) => Promise<TuiStatusLineScriptResult>;

export const TUI_TERMINAL_TITLE_ITEMS = ["workspace", "model", "status"] as const;
export type TuiTerminalTitleItem = (typeof TUI_TERMINAL_TITLE_ITEMS)[number];
export const DEFAULT_TUI_TERMINAL_TITLE: readonly TuiTerminalTitleItem[] = [];

export const TUI_NOTIFICATION_METHODS = ["auto", "osc9", "osc777", "bell", "macos", "off"] as const;
export type TuiNotificationMethod = (typeof TUI_NOTIFICATION_METHODS)[number];
export const TUI_NOTIFICATION_WHEN = ["unfocused", "always"] as const;
export type TuiNotificationWhen = (typeof TUI_NOTIFICATION_WHEN)[number];

/** Syntax themes the TUI offers: Shiki's bundled themes plus Orvlet's own `retro90` registration; nothing is downloaded. */
export const TUI_SYNTAX_THEMES = [
  "github-dark",
  "github-light",
  "github-dark-dimmed",
  "one-dark-pro",
  "one-light",
  "dracula",
  "nord",
  "monokai",
  "solarized-dark",
  "solarized-light",
  "vitesse-dark",
  "vitesse-light",
  "catppuccin-mocha",
  "catppuccin-latte",
  "min-dark",
  "min-light",
  "retro90",
] as const;
export type TuiSyntaxThemeName = (typeof TUI_SYNTAX_THEMES)[number];
export type TuiSyntaxTheme = "auto" | TuiSyntaxThemeName;

/**
 * How much of each command's output the transcript shows (ledger row 1858,
 * specs/tui-v537-cli-refresh.md): `off` hides it, the others show that many lines and say how many
 * more were left out.
 */
export const TUI_COMMAND_OUTPUT_LEVELS = ["off", "short", "normal", "long"] as const;
export type TuiCommandOutputLevel = (typeof TUI_COMMAND_OUTPUT_LEVELS)[number];
export const DEFAULT_TUI_COMMAND_OUTPUT: TuiCommandOutputLevel = "normal";
export const TUI_COMMAND_OUTPUT_LINES: Readonly<Record<TuiCommandOutputLevel, number>> = {
  off: 0,
  short: 3,
  normal: 8,
  long: 40,
};

/** How many recently used models the switcher remembers and offers. */
export const TUI_RECENT_MODELS_LIMIT = 5;

/** Mouse-wheel and trackpad scroll speed of the full-screen transcript (ledger row 1921): a multiplier. */
export const TUI_SCROLL_SPEED_MIN = 0.25;
export const TUI_SCROLL_SPEED_MAX = 8;
export const DEFAULT_TUI_SCROLL_SPEED = 1;

/** Chrome looks (specs/tui-retro-look.md): `retro` is the default. */
export const TUI_LOOKS = ["retro", "classic", "plain"] as const;
export type TuiLook = (typeof TUI_LOOKS)[number];
export const DEFAULT_TUI_LOOK: TuiLook = "retro";

/**
 * Seasonal and holiday chrome palettes (specs/tui-retro-look.md): `off` (default), `auto` (the
 * theme for the local date) or one theme id chosen by hand.
 */
export const TUI_SEASONAL_THEMES = ["off", "auto", ...SEASONAL_THEME_IDS] as const;
export type TuiSeasonalTheme = (typeof TUI_SEASONAL_THEMES)[number];
export const DEFAULT_TUI_SEASONAL_THEME: TuiSeasonalTheme = "off";

/** Ambient footer pets (specs/tui-v508-terminal-additions.md). All art is original. */
export const TUI_PET_NAMES = ["off", "pip", "moth", "custom"] as const;
export type TuiPetName = (typeof TUI_PET_NAMES)[number];
export const TUI_PET_STATES = ["idle", "running", "input", "done"] as const;
export type TuiPetState = (typeof TUI_PET_STATES)[number];

/** One validated sprite frame: up to two lines of coloured segments. */
export type TuiPetFrame = ReadonlyArray<ReadonlyArray<{ text: string; color?: string }>>;

/** A validated sprite: frames per state; `idle` always has at least one frame. */
export interface TuiPetSprite {
  name: string;
  frames: Readonly<Partial<Record<TuiPetState, readonly TuiPetFrame[]>>> & { idle: readonly TuiPetFrame[] };
}

export interface TuiPetPreference {
  name: TuiPetName;
  /** Absolute path of a custom sprite file (CLI-owned; the TUI never reads it). */
  spritePath?: string;
  /** The custom sprite the CLI read and validated. */
  sprite?: TuiPetSprite;
}

/** Leader key (specs/tui-v508-terminal-additions.md): `key` null turns it off. */
export interface TuiLeaderPreference {
  key: string | null;
  bindings: Readonly<Record<string, string>>;
}

/** Validated preferences, as the CLI passes them in and preference commands return them. */
export interface TuiPreferencesInput {
  statusLine?: readonly TuiStatusLineItem[];  statusLineScript?: TuiStatusLineScript;
  terminalTitle?: readonly TuiTerminalTitleItem[];
  vimMode?: boolean;
  keymap?: Readonly<Record<string, readonly string[]>>;
  notifications?: { method?: TuiNotificationMethod; when?: TuiNotificationWhen };
  syntaxTheme?: TuiSyntaxTheme;
  look?: TuiLook;
  seasonalTheme?: TuiSeasonalTheme;
  commandOutput?: TuiCommandOutputLevel;
  /** The external editor also shows the agent's last response as commented-out lines (row 1933). */
  editorLastResponse?: boolean;
  /** Recently used model ids (`provider/model`), newest first, for the recent-models switcher (row 1851). */
  recentModels?: readonly string[];
  scrollSpeed?: number;
  rawScrollback?: boolean;
  screenReader?: boolean;
  reducedMotion?: boolean;
  leader?: TuiLeaderPreference;
  pet?: TuiPetPreference;
  /** Kept and dismissed warnings (specs/tui-warnings-viewer.md); stored in `tui.json`. */
  warnings?: TuiWarningsState;
}
