# Terminal UI look: retro (default), classic and plain

Owner request (2026-10-18): the terminal UI should be visually distinctive, with ANSI graphics
and a 90's BBS/DOS feel, while staying readable, accessible, fast and resize-safe. This spec
defines the **look** of the interactive TUI (`apps/orvlet-cli/packages/tui`): its chrome palette,
frame glyphs, splash banner, status bar, spinner and progress bar. It does not change transcript
content, tool approvals, keyboard handling, preferences other than `look`, or the screen-reader
front end.

Prior art studied (ideas only, no code or art reused): Hermes Agent's public skin documentation
(MIT licensed) describes skinnable banner art and colours, spinner faces/verbs, labelled response
boxes, a tool-activity prefix glyph, a grayscale `mono` skin and dedicated light-background
skins. Orvlet takes the general ideas of a selectable look, a monochrome option and explicit
light-background palettes. All Orvlet art, palettes and frames are original.

## Looks

| Look | Palette | Frames | Banner | Motion |
| --- | --- | --- | --- | --- |
| `retro` (default) | 90's BBS/DOS palette, own background, light and dark variants | double-line box drawing (`╔═╗`) | framed block logo with gradient, shade shadow and tagline | retro block spinner |
| `classic` | the previous terminal-following palette (`specs/tui.md`) | rounded/single (unchanged) | the previous block logo with shimmer | braille spinner |
| `plain` | terminal default foreground and background only | ASCII (`+-|`) | ASCII-only logo | ASCII spinner, no shimmer |

- The preference is `look` in `~/.orvlet/cli/tui.json` (`"retro" | "classic" | "plain"`; absent
  means `retro`). `orvlet --look <name>` overrides it for one run without saving. `/look` shows
  the current look and the choices; `/look <name>` saves it and applies it immediately to the
  running screen (no restart). An unknown name is refused with the list of names.
- The CLI reads the saved look before the TUI starts (the same single read of `tui.json` that
  already decides screen-reader mode) and passes it as `TuiOptions.look`, so the startup screen
  is drawn in the final look. The TUI's preferences controller owns the running look; the theme
  module holds the resolved look as derived, render-time state (the same pattern as the theme
  mode), so there is one owner and no second preference store.
- Screen-reader mode (`--screen-reader`, `/screen-reader`) is unaffected: it never draws frames,
  banners or colours.
- The syntax-highlight theme (`/theme`) stays a separate preference. `auto` resolves to Orvlet's
  `retro90` Shiki theme under the dark retro look and to the previous `github-dark`/`github-light`
  otherwise. Selecting `retro90` explicitly still dresses chrome in the retro palette under the
  `classic` look (compatibility with `specs/tui.md`); under `plain` it changes syntax colours only
  when colour is available.

## Colour depth

The look's palette is chosen for the terminal's colour depth, resolved once at startup from the
environment the CLI already forwards (`terminalEnv`) plus `NO_COLOR`/`COLORTERM`:

1. `--no-color`, a non-empty `NO_COLOR` (https://no-color.org), or `TERM=dumb` → `none`.
2. `ORVLET_TUI_COLORS` = `truecolor` | `256` | `16` | `none` → that depth (explicit user override;
   an invalid value is ignored).
3. `COLORTERM` = `truecolor` or `24bit` → `truecolor`.
4. `TERM` containing `256color` → `256`.
5. Otherwise → `16`.

Behaviour per depth:

- `truecolor`: the full retro palette, vertical banner gradient and CRT scanline tint.
- `256`: the same hex palette; the renderer (OpenTUI) quantizes it to the xterm-256 cube. The
  banner uses a stepped gradient whose stops are exact cube colours, and no scanline tint.
- `16`: only the sixteen classic VGA colours (`#000000 #aa0000 #00aa00 #aa5500 #0000aa #aa00aa
  #00aaaa #aaaaaa #555555 #ff5555 #55ff55 #ffff55 #5555ff #ff55ff #55ffff #ffffff`), no gradients
  or blends. Known limit: OpenTUI 0.2.15 has no 16-colour SGR encoder; when it does not detect a
  256-colour terminal it sends 24-bit SGR. Because every colour is an exact VGA value, terminals
  that approximate 24-bit colour to their 16-colour palette (tmux with 16 colours, the Linux
  console) land on the intended colour. A terminal that ignores 24-bit SGR entirely shows its
  default colours, which stays readable because no information is carried by colour alone.
- `none`: every chrome colour is the terminal's default foreground/background (SGR 39/49), so no
  colour escape is added; the frames and banner keep their glyphs (or ASCII under `plain`).
  Shimmer and the animated logo are off. Information never depends on colour: the active spinner,
  the status separators and the `[current]` markers carry it in text.

## Light and dark terminals

The retro look has a dark variant (near-black indigo background, cyan/magenta/yellow accents,
classic blue status bar) and a light variant (light-gray "desktop" background, black text, navy
and teal accents, the same blue status bar), selected by the existing terminal theme-mode
resolution (`theme` setting, OSC theme-mode report, palette probe). Both paint their own
background, so text contrast does not depend on the terminal's background; every text/background
pair used for body text meets WCAG AA (4.5:1), checked by a unit test. `none` and `plain` use the
terminal's own colours and therefore follow the terminal.

## Elements

- **Splash banner** (empty transcript and startup screen). Retro, at least 56 columns and 18 rows: the ORVLET
  block logo inside a double-line frame, a right/bottom `░` shade shadow, a gradient from magenta
  to cyan down the rows (truecolor; stepped at 256; alternating magenta/cyan at 16), the title
  `ORVLET` set into the top border and the tagline `LOCAL-FIRST AI WORKBENCH` into the bottom
  border, and a `░▒▓█▓▒░` block-shade rule underneath. Smaller: a three-row compact banner
  (`║ ░▒▓ ORVLET ▓▒░ ║` in a double frame) that fits in 20 columns, dropped entirely below 20. Plain: an ASCII
  logo (`#` letters) in a `+-|` frame from 44 columns and 15 rows, otherwise `[ ORVLET ]`. The banner is static
  (no timer) in retro and plain.
- **Frames.** Bordered panels (input pane, approval, selection, suggestion and question panels,
  queued inputs, transcript search, file mentions, workflow cards, v508 overlays) take their border
  glyphs from the look: retro double-line, classic as before, plain ASCII custom border characters.
  The input pane's title is set as `╡ Build ╞` in retro.
- **Status bar.** Under retro the composer status row is a full-width bar in the DOS-era blue
  (`#0000aa`) with bright-white model, cyan provider, yellow effort and `│` separators, and a
  right-aligned `/ commands` hint when it fits. Configured status-line items and status scripts
  render on the same bar. Under classic and plain the row is unchanged (plain uses default colours).
- **Spinner and progress bar.** While a turn runs, retro shows a bouncing block spinner
  (`▐█▒░  ▌`-style, six columns) and, when the context window is known, a 10-cell
  `▕██████░░░░▏ 61%` progress bar instead of the bare percentage. Plain uses `|/-\` and
  `[######----] 61%`. Classic is unchanged. `reducedMotion` freezes the retro spinner on its first
  frame (the text hint still says the agent is working).

- **Transcript scrollbar.** Classic keeps OpenTUI's own scrollbar colours. Retro and `none` take
  the look's border/background colours so no foreign colour is painted. Plain hides the scrollbar
  (its thumb is drawn with block glyphs); scrolling by keyboard and wheel is unchanged.

Known limits (not hidden): OpenTUI 0.2.15 writes blank cells with a 24-bit white foreground SGR
even when every Orvlet colour is the terminal default; no visible glyph carries that colour.
Rendered Markdown graphics (math and diagram rasters) and custom footer-pet sprites keep their own
colours under `NO_COLOR`.

## Resize and performance

- Every element is a pure function of (look, depth, mode, width): the banner variant, status-bar
  hint and progress bar are recomputed on each render from the current width, with no cached
  layout and no timers beyond the existing spinner tick. Resizing below a variant's width selects
  the narrower variant on the next frame.
- Startup cost: resolving the look and building the banner model is synchronous, allocation-light
  and must stay under 2 ms (median of repeated runs, asserted by a test). The retro banner is
  static, so unlike the classic shimmering logo it adds no animation timer. The PTY verifier
  measures time-to-first-banner-frame for `retro` versus `classic`; the measured delta is recorded
  in the receipt. No file, network or terminal query is added.

## Seasonal and holiday themes (ledger row 1707)

Optional palettes for the same nine seasonal/holiday ids as the desktop app (`specs/themes.md`,
"Seasonal and holiday themes"; palettes and date rules are shared from `@orvlet/shared/seasonal-themes`).

- Preference `seasonalTheme` in `~/.orvlet/cli/tui.json`: `off` (default, absent = off), `auto`
  (the theme for the local date, per the shared rules), or one id (chosen manually). Set it with
  `/config seasonalTheme <value>`. `off` never changes anything; `auto` and a manual id only
  recolor the chrome tokens of the `retro` and `classic` looks, in the terminal's light or dark mode.
- Never applied when no color is drawn (`NO_COLOR`, `--no-color`, `TERM=dumb`, the `plain` look,
  screen-reader mode) or in 16-color terminals (the VGA palette stays); behavior, layout, glyphs
  and animation are unchanged, so reduced motion is unaffected.
- State: the preferences controller owns `seasonalTheme`; the theme module holds the render-time
  copy and the date-resolved theme id (computed from the local clock when the screen renders).
- Contrast: `tui-seasonal-theme.test.ts` asserts text, muted text, primary, error, warning and
  success against the seasonal backgrounds (4.5:1 for text, 3:1 for accents) in light and dark,
  that `off` and `plain`/`NO_COLOR` return the unchanged tokens, and that `auto` follows the date.

## Verification

- `apps/orvlet-cli/packages/tui/test/tui-retro-look.test.tsx`: depth and look resolution matrix
  (`NO_COLOR`, `--no-color`, `TERM=dumb`, `COLORTERM`, `TERM=*256color*`, `ORVLET_TUI_COLORS`),
  VGA-only 16-colour palette, default-colour intent under `none`, contrast of retro body-text pairs,
  banner and status-bar snapshots at 80x24 and 120x40 for retro, `NO_COLOR` and plain (ASCII-only
  output asserted), narrow-width fallback and resize, and the startup-cost bound.
- `apps/orvlet-cli/packages/cli/test/tui-look-preference.test.ts`: `look` file validation, `/look`
  save and response, `--look` parsing.
- `scripts/verify-tui-look-pty.mjs`: real `runTui` in a disposable PTY (fixture startup, no
  provider) at 80x24 and 120x40 for each look and for `NO_COLOR`; writes the raw ANSI and a cell
  grid per run, and the startup timings, to a receipt directory. PNG screenshots are rendered from
  the cell grid by a separate helper; they show what a VT parser (`@xterm/headless`) made of the
  bytes, not how any particular terminal application displays them.
- Not verified by these checks: appearance in specific terminal applications, real screen readers,
  and fonts lacking box-drawing or block glyphs (users of such fonts should choose `plain`).
