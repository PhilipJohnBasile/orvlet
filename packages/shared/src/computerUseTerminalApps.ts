// Terminal app detection for Computer Use (specs/computer-use.md), kept apart from computerUse.ts so
// computerUseAppTiers.ts imports it without an import cycle.
import { normalizeComputerUseApp } from "./computerUseReadOnly.js";

/**
 * Terminal apps: text typed into them can run commands, so `computer_use_type_text` into one asks
 * every time (specs/computer-use.md). Names and bundle ids are matched after normalization; a path
 * to the app bundle is matched by its last component.
 */
const TERMINAL_APPS: ReadonlySet<string> = new Set([
  "terminal",
  "com.apple.terminal",
  "iterm",
  "iterm2",
  "com.googlecode.iterm2",
  "ghostty",
  "com.mitchellh.ghostty",
  "warp",
  "dev.warp.warp-stable",
  "dev.warp.warp",
  "alacritty",
  "org.alacritty",
  "io.alacritty",
  "kitty",
  "net.kovidgoyal.kitty",
  "wezterm",
  "com.github.wez.wezterm",
  "hyper",
  "co.zeit.hyper",
  "tabby",
  "org.tabby",
  "rio",
  "com.raphaelamorim.rio",
  "wave",
  "dev.commandline.waveterm",
  "xterm",
  "org.xquartz.x11",
  "termius",
  "com.termius-dmg.mac",
  "blink",
  "cool-retro-term",
]);

export function isComputerUseTerminalApp(app: string): boolean {
  const normalized = normalizeComputerUseApp(app);
  // `pid:<n>` can name any process, a terminal included; without the name it counts as one, so
  // typing and pasting through it ask every time (specs/computer-use.md).
  if (normalized.startsWith("pid:")) return true;
  const last = normalizeComputerUseApp(normalized.split("/").filter(Boolean).at(-1) ?? "");
  return TERMINAL_APPS.has(normalized) || TERMINAL_APPS.has(last);
}
