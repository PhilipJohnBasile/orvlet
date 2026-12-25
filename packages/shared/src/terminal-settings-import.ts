// Report of importing terminal settings from another terminal emulator (specs/terminal-settings-import.md,
// row 2387). Pure shapes shared by the Local Host that reads the files and the renderer that shows
// and applies the result.
/** One xterm theme the import can carry (same shape as the terminal service's profile theme). */
export interface TerminalImportedThemeProfile {
  background?: string;
  foreground?: string;
  cursor?: string;
  cursorAccent?: string;
  selectionBackground?: string;
  black?: string;
  red?: string;
  green?: string;
  yellow?: string;
  blue?: string;
  magenta?: string;
  cyan?: string;
  white?: string;
  brightBlack?: string;
  brightRed?: string;
  brightGreen?: string;
  brightYellow?: string;
  brightBlue?: string;
  brightMagenta?: string;
  brightCyan?: string;
  brightWhite?: string;
}

/** Terminal actions Orvlet's terminal honours from an imported key binding. */
export type TerminalImportedKeyAction =
  | "newTab"
  | "closeTab"
  | "nextTab"
  | "previousTab";

export interface TerminalImportedKeybinding {
  action: TerminalImportedKeyAction;
  /** Normalised binding, for example `Cmd+Shift+T` or `Ctrl+Alt+1`. */
  binding: string;
  /** The action as the source file wrote it. */
  sourceAction: string;
}

export interface TerminalUnmappedKeybinding {
  binding: string;
  sourceAction: string;
  reason: string;
}

export interface TerminalKeybindingImportReport {
  /** Bindings read from the source (all of them, mapped or not). */
  total: number;
  mapped: TerminalImportedKeybinding[];
  unmapped: TerminalUnmappedKeybinding[];
}

export interface TerminalSettingsImportSourceReport {
  id: string;
  label: string;
  /** The file that was read; absent when none existed. */
  path?: string;
  found: boolean;
  fontFamily?: string;
  fontSize?: number;
  theme?: TerminalImportedThemeProfile;
  /** Theme fields mapped from the source (named keys). */
  colorsMapped: string[];
  /** Theme-like fields the source defines that Orvlet does not use. */
  colorsUnmapped: string[];
  keybindings: TerminalKeybindingImportReport;
  notes: string[];
  error?: string;
}

export interface TerminalSettingsImportReport {
  sources: TerminalSettingsImportSourceReport[];
  /** What the command applies when the user confirms. First found source wins per field. */
  settings: {
    terminalFontFamily?: string;
    terminalFontSize?: number;
    terminalTheme?: TerminalImportedThemeProfile;
    terminalKeybindings?: Partial<Record<TerminalImportedKeyAction, string>>;
  };
  notes: string[];
}

export const TERMINAL_IMPORTED_KEY_ACTIONS: readonly TerminalImportedKeyAction[] = [
  "newTab",
  "closeTab",
  "nextTab",
  "previousTab",
];

/** Settings keys the import command writes; used by tests and the report dialog. */
export const TERMINAL_SETTINGS_IMPORT_APP_SETTINGS = [
  "terminalFontFamily",
  "terminalFontSize",
  "terminalTheme",
  "terminalKeybindings",
] as const;
