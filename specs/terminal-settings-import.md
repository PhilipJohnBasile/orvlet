# Import terminal settings from another terminal

Ledger row 2387. One command reads the user's existing terminal emulator configurations and maps
their font, colours and tab keybindings into Orvlet's integrated terminal, showing exactly what was
and was not mapped.

## Surface

**Command Center → Import terminal settings…** (`import-terminal-settings`). The dialog reads the
files first and lists every source. Nothing is written until **Import settings**. The settings it
writes are the ordinary terminal settings (`terminalFontFamily`, `terminalFontSize`,
`terminalTheme`, `terminalKeybindings`); there is no hidden second profile.

The command runs in the window's Local Host, beside the files, through
`ITerminalService.importSettings()`. It never starts a terminal, reads credentials or writes
anything. Remote workspaces do not offer it: it imports this Mac's terminal applications.

## Sources

| Source | File | Font | Colours | Keybindings |
| --- | --- | --- | --- | --- |
| iTerm2 | `~/Library/Preferences/com.googlecode.iterm2.plist` | default profile `Normal Font` | foreground, background, cursor, selection, ANSI 0–15 | read and counted, not mapped |
| Terminal | `~/Library/Preferences/com.apple.Terminal.plist` | startup/default profile font | text, background, cursor, selection, ANSI 0–15 | not present in current files |
| Kitty | `~/.config/kitty/kitty.conf` or `~/Library/Application Support/kitty/kitty.conf` | `font_family`, `font_size` | `foreground`, `background`, `cursor`, `selection_background`, `color0`–`color15` | `map …` new/close/next/previous tab |
| Alacritty | `~/.config/alacritty/alacritty.{toml,yml,yaml}` or `~/.alacritty.{toml,yml}` | `[font.normal].family`, `[font].size` | `[colors.*]` | `[[keyboard.bindings]]` new/close/next/previous tab |
| WezTerm | `~/.wezterm.lua` or `~/.config/wezterm/wezterm.lua` | literal `font`/`font_size` | literal `colors` values | new/close/next/previous tab actions |
| Warp | the first `~/.warp/themes/*.yaml`, plus `~/.warp/keybindings.yaml` | — (Warp themes carry no font) | background, foreground, accent, ANSI normal/bright | `keybindings:` new/close/next/previous tab |

A missing file is listed as not found; a malformed file is listed with its error and does not stop
the others. iTerm2 and Terminal are macOS-only; Kitty, Alacritty and WezTerm are read on any
platform.

## What maps

- **Fonts:** family and size. The first source that defines each field wins; imported values become
  explicit terminal settings, so they apply even when **Inherit the system terminal profile** is on.
  The font stack keeps Orvlet's fallbacks.
- **Colours:** foreground, background, cursor, cursor accent, selection background and the sixteen
  ANSI colours. Fields merge across sources: the first source that defines a field wins, later
  sources fill the gaps.
- **Keybindings:** one binding per terminal action, imported into `terminalKeybindings`:

  | Terminal action | Orvlet action |
  | --- | --- |
  | new tab / new window / CreateNewTab / SpawnTab | open a terminal tab |
  | close tab / close window / CloseTab / CloseCurrentTab | close the active terminal tab |
  | next tab / NextTab / ActivateTabRelative(1) | next tab (wraps) |
  | previous tab / PreviousTab / ActivateTabRelative(-1) | previous tab (wraps) |

  Imported bindings take precedence over the built-in Ctrl+Tab / Ctrl+1–9 / Ctrl+Shift+T
  shortcuts; the built-ins still work for presses the imported set does not claim. Every other
  action is listed under **Not mapped** with the source action and a reason. iTerm2 key bindings
  are always reported as not mapped: the plist stores key codes and numeric actions, so guessing
  what an unknown action does would be unsafe.
- **Key names:** `cmd`/`command`/`super`/`win` → Cmd, `ctrl`/`control` → Ctrl,
  `alt`/`opt`/`option` → Alt, `shift` → Shift; letters are case-insensitive. Only single
  characters, F1–F24, Tab, Space, Enter, Escape, Backspace, Delete, arrows, Home, End, PageUp and
  PageDown are accepted.

## Limits

- Colours written by a Lua function (WezTerm's `wezterm.color` helpers) cannot be evaluated without
  running the file; only literal strings are read, and the source note says so.
- Kitty's `kitty_mod` placeholder is not expanded.
- Warp keybinding actions beyond the four tab actions are reported, not guessed.
- The command reports the settings it writes; terminals already open keep their current font/theme
  until they are reopened. The dialog says so.
- iTerm2/Terminal plist reading uses `plutil`; a binary or unusual plist that `plutil` cannot convert
  is reported as unreadable rather than approximated.

## Verification

- `packages/services/test/terminalSettingsImport.row2387.test.ts`: binding normalisation; Kitty,
  Alacritty, WezTerm and Warp font/colour/tab-binding parsing; unsupported actions reported;
  missing sources; first-source-wins and colour merging.
- `packages/ui/test/terminalTabShortcuts.row2561.test.ts`: imported bindings precede the defaults
  and require exact modifiers.
- `tests/fixtures/terminal-settings-import-real-app.row2387.mjs` (real Electron app, disposable
  home): the command lists sources, applies a Kitty configuration, new terminals use its font and
  colours, and the imported tab binding opens a tab.
