# Color themes

## Goal

Beyond System, Light, Dim and Dark, a user can pick one of a few built-in color themes or load their own
theme file, see it before applying it, and is warned when its text would be hard to read. Themes
only change the semantic color tokens of `DESIGN.md`; components are never styled one by one.

## Model

- A **color theme** is a set of token values for the `light`, `dim`, and `dark` appearances.
  The System/Light/Dim/Dark choice (`themePreference`: `system`, `orvlet-light`, `orvlet-dim`,
  `orvlet-dark`, with legacy `light`, `dim`, `dark` normalized to `orvlet-*`) decides which
  appearance applies; the theme decides the colors inside it.
- **Dim appearance (`orvlet-dim` / `.theme-orvlet-dim`)**: A third first-class appearance positioned
  between Light and Dark ("not so bright, not so dark — genuinely dim"). Base canvases sit in the
  mid-low luminance band (~17%–26% HSL lightness, twilight charcoal/slate tinted faithfully to each
  theme's hue), paired with gently elevated cards, subtle borders, and low-glare off-white ink.
  At runtime, Dim keeps `.dark` on the document root alongside `.theme-orvlet-dim` and
  `data-theme-appearance="dim"` so Tailwind `dark:` utilities, native scrollbars, browser
  `color-scheme`, Electron `nativeTheme`, and binary light/dark third-party surfaces stay legible
  while Orvlet's `--color-*` semantic tokens deliver the true Dim surface palette.
- **Use Dim for System Dark (`preferDimForSystemDark`)**: Opt-in boolean preference in app settings
  (default `false`; absent or invalid values read as `false`), surfaced in Settings → Appearance
  under **App theme**. The row stays mounted in the DOM and is disabled when `themePreference` is
  not `"system"` so switching `App theme` never shifts controls vertically. When enabled and `themePreference` is `"system"`,
  OS Dark appearance (`prefers-color-scheme: dark`) resolves to **Dim** (`orvlet-dim`) instead of
  **Dark** (`orvlet-dark`), giving Light by day and Dim at night; OS Light appearance still resolves
  to **Light** (`orvlet-light`). When disabled (default), System preserves Light/Dark resolution.
  State ownership follows `themePreference`: `setting.json` is the durable copy, the Zustand store
  owns live renderer state and cross-window broadcast, `useThemePreferenceSettingsSync` reconciles
  them without spurious writes, and `localStorage` (`orvlet-prefer-dim-for-system-dark`) mirrors the
  flag for pre-paint bootstrap.
- Tokens are the semantic color tokens listed in `DESIGN.md` ("Color Palette"), written without the
  `--color-` prefix (`background`, `foreground`, `foreground-subtle`, `border`, `primary`, …). The
  list is `THEME_TOKEN_NAMES` in `packages/shared/src/color-themes-tokens.ts` (exported from `@orvlet/shared/color-themes`); a token not in it is refused.
  A theme may set any subset; tokens it leaves out keep the built-in value.
- Values are CSS colors in one of these forms: `#rgb`, `#rrggbb`, `#rrggbbaa`, `rgb()`/`rgba()`,
  `hsl()`/`hsla()` with numeric arguments. Anything else (names, `var()`, `url()`, expressions) is
  refused, so a theme file can never inject CSS.

## Built-in themes

`clean` (the default selection since 2026-11-09; calm neutral surfaces with one indigo accent),
`odyssey` (cinematic Station White, Void Black and Orbital Silver surfaces with HAL Red reserved for
signals; the former default), `default` (the DESIGN.md palette; sets nothing), `slate` (cool
blue-gray surfaces), `paper` (warm sepia surfaces), `forest` (green-tinted surfaces and accent),
`midnight` (indigo night surfaces, violet-blue accent), `dusk` (plum twilight surfaces, rose
accent), `ocean` (teal surfaces, aqua accent) and `high-contrast` (black/white text and stronger
borders). Except `default`, every built-in sets the full token map (chrome, content, editor
source set, terminal, status/diff) in all three appearances (`light`, `dim`, and `dark`), so no
surface silently falls back to Default. Every built-in passes the contrast and legibility checks
below in all three appearances (`packages/ui/test/colorThemes.test.ts`,
`packages/ui/test/themeLegibility.row2115.test.ts`), and every theme's Dim canvas luminance sits
strictly between its Dark and Light canvases.

Six more built-ins are adapted from palettes published by Digital Synopsis (via Color Hex);
only the published hex values are used, every token is an original adaptation tuned to pass
the same contrast and AA legibility gates (`packages/shared/src/color-themes-palettes-d.ts`).
They are appended after the ten above, which keep their ids and registry order:

- `blueberry` (cool indigo-denim surfaces from `#D0E1F9`, deep navy ink, royal cobalt accent)
- `cappuccino` (steamed-milk cream and roasted espresso surfaces, russet-terracotta accent in light, toasted crema in dim/dark)
- `moonlight` (cool lunar silver-mist and obsidian-fog surfaces, lagoon-slate cyan accent, lunar gold and coral status)
- `skyline` (wisteria-alabaster and smoky observatory-violet surfaces, royal amethyst/iris accent)
- `catalog` (archival warm paper and walnut-mahogany surfaces with umber ink, mid-century teal accent; crimson stays destructive)
- `water-bearer` (Nordic glacial frost and arctic fjord surfaces, pewter-slate ink, glacial aqua accent)

Four additional studio-grade curated built-ins (`packages/shared/src/color-themes-palettes-f.ts`,
`packages/shared/src/color-themes-palettes-dim-d.ts`) are appended after `water-bearer` (keeping every prior id and order unchanged):

- `graphite` (Swiss monochrome warm-alabaster paper and matte carbon-graphite surfaces with restrained ink/titanium accent)
- `sage` (hushed botanical celadon-stone and basalt-moss surfaces with calm eucalyptus-sage accent)
- `amber` (warm ivory-stone and mastering-studio obsidian-soot surfaces with burnished bronze/vacuum-tube amber accent)
- `terracotta` (sun-baked limestone-travertine and volcanic adobe surfaces with burnt-sienna clay accent)

Sixteen curated developer-palette built-ins inspired by beloved VS Code theme color moods (`packages/shared/src/color-themes-palettes-g.ts`, `packages/shared/src/color-themes-palettes-h.ts`, `packages/shared/src/color-themes-palettes-i.ts`, `packages/shared/src/color-themes-palettes-j.ts`, `packages/shared/src/color-themes-palettes-dim-e.ts`, `packages/shared/src/color-themes-palettes-dim-f.ts`) are appended after `terracotta` — bringing the gallery to 36 built-ins (nine complete 4-column rows) while keeping all 20 prior ids and order untouched. Every id, display name, mood description, token set, and panoramic SVG backdrop is an original Orvlet design:

- `tokyo-ink` (Adapted — stormy indigo night, misty day-indigo paper, sapphire accents, and crisp lantern syntax)
- `nordic-frost` (Adapted — polar slate, snow-storm paper, glacial frost-cyan accents, and matte aurora syntax)
- `retro-groove` (Adapted — warm retro parchment, toasted olive-charcoal, and burnished ochre-olive syntax)
- `velvet-rose` (Adapted — soho dusk iris, warm dawn paper, and muted rosewood-pine syntax)
- `pastel-mocha` (Adapted — creamy latte, cozy mocha slate, and soothing pastel-mauve syntax)
- `moss-paper` (Core — warm botanical parchment, soft forest-olive slate, and leafy moss syntax)
- `mirage-gold` (Adapted — crisp cool ink, twilight maritime mirage, and luminous marigold accents)
- `vampire-plum` (Adapted — nocturnal graphite-plum with electric orchid, rose-pink, and mint syntax)
- `solstice-teal` (Adapted — precision cream parchment, deep petrol-teal dark, and balanced cyan syntax)
- `obsidian-citrus` (Adapted — smoky charcoal obsidian with vivid citrus-lime, magenta, and gold syntax)
- `neon-twilight` (Adapted — retro twilight violet with electric magenta, laser cyan, and gold syntax)
- `studio-graphite` (Core — balanced studio charcoal, crisp sky-blue accents, and classic coder syntax)
- `mint-obsidian` (Core — minimalist blue-black obsidian with luminous seafoam-mint and ice syntax)
- `charcoal-apricot` (Core — matte carbon minimalism accented with restrained warm apricot and mint)
- `inky-paper` (Core — cream book paper, fountain-pen ink, and archival jewel-tone syntax)
- `wave-indigo` (Core — lotus washi paper, sumi-ink indigo, and woodblock pigment syntax)

### Studio WCAG contrast gate and 2026-11 palette elevation

Every non-`default` built-in theme (except `clean`, which is tuned separately under Clean pro direction)
and every seasonal theme meets a strict mathematical WCAG 2.1 contrast and elevation contract across
all three appearances (`light`, `dim`, `dark`), verified in `packages/shared/test/colorThemesContrast.test.ts`:

- **Primary reading text (AAA):** `foreground` clears `>= 7.0:1` on `background`, `card`, `panel`, `sidebar`, `header`, `popover`, `menu`, and `input`.
- **Secondary and tertiary text (AA):** `foreground-subtle` and `foreground-subtlest` clear `>= 4.5:1` on `background`, `card`, `panel`, `sidebar`, `header`, `popover`, `menu`, and `input`.
- **Interactive control boundaries (WCAG 1.4.11):** `input-border` clears `>= 3.0:1` (targeting `>= 3.2:1` on all elevated, new, and seasonal themes) against `background`, `card`, `sidebar`, and `surface` (composited over `background`), preventing off-white or mid-slate input/track border collapse.
- **Focus indicator:** `ring` clears `>= 4.5:1` on `background`, `card`, and `sidebar`.
- **Primary action and semantic signals:** `primary-foreground` on `primary` clears `>= 4.5:1`; `brand`, `success`, `warning`, `destructive`, and `icon-blue` (info/link blue) clear `>= 4.5:1` on `background` and `card`.
- **Syntax highlighting contrast (AA / AAA):** Every non-`default` built-in theme and every seasonal theme supplies calibrated values for all 13 `syntax-*` tokens across Light, Dim, and Dark; every `syntax-*` token clears `>= 4.5:1` (`>= 7.0:1` for `high-contrast`) against both `background` (editor/diff canvas) and `card` (fenced code block surface).
- **Terminal legibility (AAA):** `terminal-fg` on `terminal-bg` clears `>= 7.0:1`.
- **Four-tier surface ladder:** Every theme establishes distinct perceptual steps across `sidebar`, `panel` (defaulting between `sidebar` and `background`), `background`, and `card` (plus lifted `popover`/`menu` surfaces in Dim and Dark, and a subtly recessed `input` surface between `sidebar` and `background` in Dim and Dark), with Dim luminance strictly between Dark and Light, `border` hairlines kept quiet (~13%–15% ink) while `input-border` stays crisp (`>= 3.2:1`), and `selected` stronger than `hover` in luminance contrast while preserving `>= 4.5:1` for `foreground-subtle` over selected sidebar/panel rows.
- **Accent and Increased Contrast cascade (`data-accent`, `data-contrast="more"`):** `ACCENT_OWNED_TOKENS` includes `input-border-focused` alongside `brand`, `primary`, `primary-foreground`, and `ring` so custom accents style focused input borders cleanly; Light accent presets use darkened contrast-safe hues (`#0850b5`, `#6d33c4`, `#126732`, `#963b00`, `#ac1d60`) with `95%` ring mix so focus outlines clear `>= 4.5:1` on tinted sidebars and warm surfaces. `CONTRAST_OWNED_TOKENS` includes `card-border`, `input-border`, `input-border-hover`, `ring`, and `warning` alongside foreground and border tokens, and `[data-contrast="more"]` rules guard `:not([data-color-theme="high-contrast"])` (while `colorThemeVariables` preserves `high-contrast`'s AAA tokens verbatim) and strengthen `--color-ring` via `color-mix(in oklab, var(--color-brand) ...)` so increased contrast strengthens every standard theme without ever downgrading `high-contrast` or `clean`.
- **Consistent state application & persistence:** `applyAppearancePreferences` resolves `effectiveColorTheme` once with a single timestamp `now` for `data-color-theme`, stage backdrop, inline CSS variables, and the boot theme record (which captures up to 128 variables so full custom themes with syntax tokens never drop font or backdrop variables). Appearance writes clear omitted optional toggles (`autoSeasonalThemes`, emptied `slotThemes`, and stale `publishedThemeId` on manual theme switches) explicitly through `writeAppearancePatch`. Unchecked switch tracks (`--color-switch-track`) and dark destructive badges (`dark:bg-destructive/12`) maintain WCAG contrast on cards across Light, Dim, and Dark.
- **Theme picker swatches:** `ColorThemeQuickRow` and `ColorThemeGallery` preview all four defining roles (`sidebar`, `background`, `card`, and `accent`) with crisp semantic framing in Light, Dim, and Dark, and every built-in and seasonal theme ships unique `light` and `dark` panoramic vector SVG backdrops (`packages/ui/src/assets/backgrounds/themes/<id>-{light,dark}.svg`) used by the previews; the workspace stage draws them for every named theme except Clean, which (with custom themes that fall back to it) sets `--theme-stage-backdrop: none` so the default first screen is a flat canvas. Because Clean paints no backdrop, its two preview SVGs (`clean-light.svg`, `clean-dark.svg`; the dark one also stands for Dim) are flat miniatures of the current Clean tokens (canvas, sidebar, a `card` composer with its hairline and the brand accent), not a panorama, so the theme picker thumbnail matches what Clean actually paints.

### Clean, the default style (owner direction 2026-11-09, dark/dim surface ladder and selection polarity calibrated 2026-11-22)

Clean keeps calm neutral surfaces with one indigo accent across Light, Dim, and Dark (`specs/clean-pro-ui.md`), with unified `sidebar < panel < canvas < card < popover` elevation polarity and unified tonal `--color-selected` navigation selection across primary sidebar and sub-navigation rails in every appearance: Light steps `#ECECEF` sidebar < `#F1F1F3` sub-nav rail (`panel`) < `#F6F6F7` canvas < `#FFFFFF` card (`#E6E7EC` `card-selected`); Dim steps `#1D2128` sidebar < `#21252D` sub-nav rail (`panel`) < `#262A32` canvas < `#303540` card < `#363C49` popover (`#1A1E25` recessed `input`, `#3B4252` `card-selected`); Dark steps `#090A0D` sidebar < `#0F1117` sub-nav rail (`panel`) < `#15171F` canvas < `#1D202A` card < `#222530` popover (`#0C0D11` recessed `input`, `#2F3444` `card-selected`). Primary actions use `#FFFFFF` on calm indigo (`#3A5FC0`, `5.87:1`) in Light, and unified luminous indigo `#6E9CFF` with `#0A0D14` ink (`7.28:1` AAA text contrast, `>= 4.0:1` fill contrast on every canvas/card/popover surface) across both Dim and Dark so dark appearances never flip primary button polarity. Disabled primary buttons use a clear transparent bordered disabled shell (`border-input-border bg-transparent text-foreground-subtlest`) distinct from enabled secondary and outline buttons. Text fields, textareas, checkboxes, radios and switch tracks use `input-border` calibrated to clear WCAG 1.4.11 (`>= 3.2:1` against sidebar, canvas and cards in Light, `>= 3.0:1` in Dim and Dark); outline buttons, Select triggers and segmented control tracks use the quiet derived `control-border` (foreground at 20%, mapped back to `input-border` under increased contrast and in High contrast); cards use the quiet `card-border` hairline (`rgba(24, 24, 27, 0.10)` in Light, `rgba(234, 236, 239, 0.12)` in Dim, `rgba(255, 255, 255, 0.10)` in Dark; `border-border-hover` on hover), enabled unchecked switches keep `>= 3.2:1` track fill contrast with a crisp white thumb while disabled unchecked switches use a recessed `bg-surface` track inside a `border-input-border` (`>= 3.2:1`) perimeter with a flat `bg-foreground-subtlest` thumb (`>= 5.0:1` against track), and unselected checkboxes/radios use `border-foreground/55 dark:border-foreground/65`. Every semantic text token (`foreground`, `foreground-subtle`, `foreground-subtlest`, `brand`, `icon-blue`, `warning`, `destructive`, `success`, `diff-added`, and `git-modified`) clears `>= 4.5:1` WCAG AA across all resting surfaces and `--color-selected`, with a clear visual luminance step between `foreground-subtle` and `foreground-subtlest`. Keyboard focus rings use `94%` brand alpha (`>= 4.5:1` on every resting surface) painted via one unified `2px` `:focus-visible` outline (`outline-offset: 1px` with `z-10` on joined segmented/stepper items; `2px` on filled primary/semantic buttons) across buttons, links, selects, range sliders, segmented radios, `Input`, and `Textarea` without stacked double rings or residual shadows.

| Token | Light | Dim | Dark |
| --- | --- | --- | --- |
| `background` (canvas) | `#F6F6F7` | `#262A32` | `#15171F` |
| `panel` (sub-nav rail) | `#F1F1F3` | `#21252D` | `#0F1117` |
| `card` | `#FFFFFF` | `#303540` | `#1D202A` |
| `input` | `#FFFFFF` | `#1A1E25` | `#0C0D11` |
| `popover`, `menu` | `#FFFFFF` | `#363C49` | `#222530` |
| `sidebar` | `#ECECEF` | `#1D2128` | `#090A0D` |
| `card-selected` | `#E6E7EC` | `#3B4252` | `#2F3444` |
| `border` | `rgba(24, 24, 27, 0.10)` | `rgba(234, 236, 239, 0.11)` | `rgba(255, 255, 255, 0.10)` |
| `card-border` | `rgba(24, 24, 27, 0.10)` | `rgba(234, 236, 239, 0.12)` | `rgba(255, 255, 255, 0.10)` |
| `popover-border` | `rgba(24, 24, 27, 0.12)` | `rgba(234, 236, 239, 0.14)` | `rgba(255, 255, 255, 0.14)` |
| `input-border` (text fields, checkboxes, radios, switches) | `rgba(24, 24, 27, 0.50)` | `rgba(234, 236, 239, 0.42)` | `rgba(244, 244, 245, 0.40)` |
| `control-border` (derived, every theme) | foreground at 20% | foreground at 20% | foreground at 20% |
| `foreground` | `#18181B` | `#EAECEF` | `#F4F4F5` |
| `foreground-subtle` | `#52525C` | `#C0C7D2` | `#B4B4BF` |
| `foreground-subtlest` (placeholders, hints) | `#5A5A64` | `#B4BCC8` | `#A3A3B0` |
| `menu-hover` | `#E4E6ED` | `#434A5A` | `#323747` |
| `hover` / `selected` | 8% / 12% ink | 11% / 15% soft ink | 8% / 16% ink |
| `primary` | calm indigo `#3A5FC0` (`#FFFFFF` foreground) | luminous indigo `#6E9CFF` (`#0A0D14` foreground) | luminous indigo `#6E9CFF` (`#0A0D14` foreground) |
| `brand` (links, accent text) | `#2A4DA6` | `#94BBFF` | `#82B0FF` |
| `ring` | `rgba(42, 77, 166, 0.94)`, never HAL red | `rgba(164, 200, 255, 0.94)`, never HAL red | `rgba(122, 168, 255, 0.94)`, never HAL red |

Canvas, sidebar and card stay three distinct tones; `foreground-subtle` and `foreground-subtlest` clear 4.5:1 AA on every resting surface; hover clears 1.15:1 and stays quieter than selection. `.theme-orvlet-light`, `.theme-orvlet-dim` and `.theme-orvlet-dark` in `packages/ui/src/styles.css` carry the same surfaces for first paint and `default`. HAL Red stays the logo dot, terminal cursor and destructive role only.

**Default migration (default selection only).** `DEFAULT_APPEARANCE_PREFERENCES.colorTheme` is `clean`, so
a missing or invalid stored `colorTheme` normalizes to `clean`. A saved `odyssey`, `default`, any other
built-in, a seasonal theme or `custom` is never rewritten, because the settings file stores the full
normalized preferences and a stored `odyssey` cannot be told apart from an explicit choice. A user who
wants the new look picks Clean in Settings > Appearance > Color theme. No saved data is reset.

### Odyssey (the former default, now a named theme)

Odyssey was Orvlet's original default in both appearances, built around the 2001-inspired
identity: Jost geometric caps, mono instrument labels, Orbital Silver support, a monolith-black
app tile and HAL Red as the signal. For long desktop sessions the app surfaces are softened from
the film's extremes. The light palette is a warm control-room stone (`#E9E4DB` background,
`#DFD9CE` recessed sidebar, `#FAF7F0` raised cards, `#CFC8BC` borders) with ink text; the dark
palette is a charcoal interior (`#15171B` background, `#101216` sidebar, `#1A1D22` raised sheet,
`#20242A` cards, `#343A43` borders). The exact Station White `#F2F1ED` and Void Black `#050608`
anchors remain the terminal and brand extremes. Orbital Silver (`#747D89`) and quiet tints of
the same surfaces carry secondary text and hover borders.

HAL Red (`#C80F24`, lightened to `#FF5265` only where dark-mode text contrast requires it) is
the signal color: brand, focus rings, links, terminal selection, the active workspace view and
active navigation rows. It is never a full-surface fill; row selection uses a stronger neutral
ink/paper tint than hover. Primary actions use the ink anchor (`#050608` light, `#F2F1ED` dark),
so a normal button or an enabled switch does not read as a warning. The draft empty state is the
one display moment: a mono uppercase kicker with the red signal dot and the greeting in
wide-tracked Jost caps. Newsreader remains bundled for editorial surfaces but is not used in the
shell. Warning is a lighter HAL Red (`#D81E33` light, `#FF6B7A` dark), destructive a deeper red
(`#93091A` light, `#D92D20` dark), and success stays ink (`#050608` light, `#F2F1ED` dark) with
an icon or text cue.

Changing the default selection does not rewrite saved choices: until 2026-11-09 a missing or invalid
`colorTheme` normalized to `odyssey`; it now normalizes to `clean`, while a saved `odyssey`,
`default`, another built-in, or `custom` remains selected. Odyssey keeps its id, name and palette.

## User theme file

```json
{
  "name": "Night owl",
  "light": { "background": "#fbfbfb", "foreground": "#1b1b1b" },
  "dim": { "background": "#232e3c", "foreground": "#dde5f0", "primary": "#8bb8ff" },
  "dark": { "background": "#011627", "foreground": "#d6deeb", "primary": "#82aaff" }
}
```

- `name` (1–60 characters) and at least one of `light` / `dim` / `dark` are required; at most 120
  tokens per appearance; the file is at most 64 KiB. `parseUserThemeFile` validates it with a
  runtime schema and reports the first problem with its path ("dark.background: not a CSS color").
- **Backward compatibility for custom/imported/shared themes**: `dim` is optional on input. When a
  user or imported theme omits `dim`, `resolveThemeTokens` deterministically synthesizes a
  legible, contrast-safe `dim` token set from its `dark` and/or `light` tokens (lifting dark
  surfaces into the mid-low twilight band while preserving hue and enforcing WCAG AA foreground,
  secondary text, brand, and hover distinction), so previously saved or shared themes never break.
- Settings → Appearance → **Color theme** has **Load theme file…** (system file picker; read through
  the Local Host's file service) and an editor with the JSON text. The theme is stored in the
  settings file as `appearancePreferences.customTheme` (validated again when read; an invalid stored
  theme is dropped, the other appearance settings stay) and selected as `colorTheme: "custom"`.
  Nothing is uploaded.

## Theme share string (ledger row 977)

- Settings → Appearance → **Color theme** has **Copy theme share string** and **Paste theme share
  string** beside Load theme file. A share string is `orvlet-theme-v1.` plus the base64url of
  `{"v":1,"theme":<user theme>}` (`packages/shared/src/color-theme-share.ts`, pure, no network).
- Copy encodes the editor's current theme only when it is valid (an invalid draft shows an error
  and copies nothing) and writes it to the clipboard.
- Paste opens a text field; **Import share string** decodes it. Decoding refuses, with a visible
  error and no change to the editor: input over 48 Ki characters, a missing or different prefix or
  version, characters outside the base64url alphabet, damaged base64, invalid UTF-8 or JSON, an
  envelope with extra keys, and any theme the theme-file validation rejects (bad colors, unknown
  tokens, more than 120 tokens, no light or dark). A valid string fills the JSON editor for review;
  nothing applies before Apply theme.
- Tests: `packages/ui/test/colorThemeShare.test.ts` (round trip, every refusal) and
  `tests/fixtures/theme-share-string-real-app.row977.mjs` (real app: copy, damage, paste, import).

## Importing a theme from another editor

Settings → Appearance → **Color theme** also has **Import VS Code / Cursor theme…**, **Import
JetBrains (.icls)…**, **Import JetBrains UI theme (.theme.json)…** and **Import Nova theme…**:
the user picks a local theme file (VS Code-format theme JSON, a JetBrains `.icls` editor color
scheme or `.theme.json` UI theme, or a Nova theme CSS file — Nova has no theme JSON format) and
Orvlet translates the colors it can honestly use into the user theme format above, filling the
same editor, preview and **Apply** flow. Nova selectors and common VS Code TextMate and semantic
token colors fill the optional syntax tokens below. Nothing is fetched and nothing applies before
**Apply theme**. The full mappings, provenance and reporting rules are in
`specs/cross-editor-compatibility.md`.

## Syntax colors and App + Code theme Mix-and-Match

`THEME_TOKEN_NAMES` includes thirteen editor syntax tokens, one per slot of the file editor's and code viewer's syntax palette (`specs/file-editor.md`, "Palette"): `syntax-keyword`, `syntax-string`, `syntax-string-special`, `syntax-value`, `syntax-constant`, `syntax-type`, `syntax-function`, `syntax-property`, `syntax-parameter`, `syntax-tag`, `syntax-comment`, `syntax-punctuation` and `syntax-meta` (`SYNTAX_THEME_TOKEN_NAMES`). Every non-`default` built-in theme and every seasonal theme defines calibrated, WCAG AA–verified (`>= 4.5:1` on both `background` and `card`; `>= 7.0:1` for `high-contrast`) syntax tokens across Light, Dim, and Dark (`packages/shared/src/color-themes-syntax.ts`). A user theme (written by hand, edited, or imported) may set any subset of them; omitted syntax tokens fall back to semantic token mixes. They follow the same plain CSS color value rules as every token.

### Mix-and-Match (independent App theme and Code theme)

Users can pair any **App theme** (application chrome, sidebar, cards, chat prose, controls) with any **Code theme** (file editor, diff viewer, code viewer, and fenced code blocks), including cross-polarity pairings (for example, Clean Light app chrome with Tokyo Ink Dark or Vampire Plum Dark code, or Midnight Dim app chrome with Solstice Teal Light or Inky Paper Light code):

- **State ownership & schema (`packages/shared/src/appearance-preferences.ts`):** Two optional fields on `AppearancePreferences`, persisted in `setting.json` through `appearancePreferencesPatchSchema` and normalized field by field (invalid values fall back cleanly without resetting other preferences):
  - `codeTheme?: CodeThemeId` (`"match-app"` | any `ColorThemeId`). Absent or `"match-app"` follows the active App theme (including per-slot and automatic seasonal rules). Any built-in, seasonal, or valid `"custom"` theme id decouples coding surfaces from the App theme.
  - `codeThemeAppearance?: CodeThemeAppearance` (`"match-app"` | `"light"` | `"dim"` | `"dark"`). Absent or `"match-app"` follows the active App appearance; explicit `"light"`, `"dim"`, or `"dark"` sets the coding surface appearance independently of the App appearance.
  - Pure resolver `effectiveCodeTheme(preferences, slot, now)` returns `{ themeId, appearance, isIndependent }`.
- **Runtime CSS variable channel (`packages/ui/src/lib/colorThemes.ts`, `packages/ui/src/lib/appearancePreferences.ts`):**
  - `applyAppearancePreferences` resolves `effectiveCodeTheme` with the same `now` timestamp as `effectiveColorTheme` and writes `--code-*` custom properties (`--code-bg`, `--code-card-bg`, `--code-gutter-bg`, `--code-panel-bg`, `--code-popover-bg`, `--code-popover-border`, `--code-border`, `--code-input-bg`, `--code-input-border`, `--code-fg`, `--code-fg-subtle`, `--code-fg-subtlest`, `--code-brand`, `--code-selection`, `--code-selection-focused`, `--code-current-line`, `--code-find-highlight`, `--code-find-highlight-active`, `--code-diff-added`, `--code-diff-removed`, `--code-warning`, `--code-icon-blue`, and all 13 `--code-syntax-*` variables) plus `data-code-theme`, `data-code-appearance`, and `data-code-theme-independent` on the root element.
  - Boot snapshots (`packages/ui/src/lib/bootTheme.ts`) capture up to 256 variables and persist `data-code-theme`, `data-code-appearance`, and `data-code-theme-independent` so frame one paints the chosen App + Code mix without flash.
- **Unified consumption across coding surfaces:**
  - **File editor (CodeMirror):** `packages/ui/src/file-editor/codemirror/syntaxPalette.ts` and `theme.ts` read `--code-*` tokens (falling back to `--color-*` when unset), so switching App or Code themes updates live editor surfaces, gutters, selection, git markers, and syntax instantaneously without recreating the view or losing undo history.
  - **Fenced code blocks (Shiki):** `packages/ui/src/lib/orvletShikiTheme.ts`, `shikiHighlighter.ts`, and `highlight.worker.ts` support the CSS-variable Shiki theme `"orvlet-code"` mapping TextMate scopes directly to `--code-syntax-*`, `--code-diff-added`, and `--code-diff-removed`. When an independent Code theme or appearance is active, fenced code block bodies paint on `--code-bg` / `--code-fg` while keeping header actions legible in app chrome.
  - **Code & Diff viewers (`@pierre/diffs`):** `packages/ui/src/lib/orvletShikiTheme.ts` and `diffsHighlighterEngine.ts` register custom CSS-variable themes `"orvlet-code-light"` and `"orvlet-code-dark"` so `CodeViewer`, `DiffViewer`, and `DiffsWorkerPoolProvider` apply the active Orvlet Code theme across main-thread and worker rendering (honoring `--code-bg`, `--code-fg`, `--code-diff-added`, `--code-diff-removed`, and `--code-syntax-*`). Explicit legacy Shiki `BundledTheme` overrides remain supported where requested.
- **Settings UI (`packages/ui/src/settings/CodeThemeSettings.tsx`, `ColorThemeSettings.tsx`, `ThemeWorkspaceMiniature.tsx`):**
  - Settings → Appearance surfaces **Code palette & appearance** with **Syntax palette** (Match app theme or any built-in/seasonal/custom theme) and **Code appearance** (`SegmentedControl`: Match app / Light / Dim / Dark), alongside a live **Mix-and-Match** workspace miniature showing the active App chrome (header, sidebar, tabs) paired with the chosen Code surface (gutter, editor background, selection, and syntax tokens). Both Interface and Code themes tabs reflect the same single `appearancePreferences` owner with zero duplicate state or broadcast loops.

## Live preview and contrast

- The theme gallery shows original workspace miniatures with a local Light, Dim and Dark
  toggle, search, and All, Core, Adapted and Seasonal filters. Arrow keys move focus through the
  visible grid. Enter, Space or click chooses the focused theme family; an active slot or
  seasonal rule is identified in the gallery. Gallery controls leave saved appearance mode alone.
- The theme-file editor previews the draft in a separate workspace miniature with ANSI swatches.
  Light, Dim and Dark preview tabs resolve the draft directly, including synthesized Dim, without
  applying slot or seasonal rules. Contrast checks cover each of the three draft appearances.
  **Apply theme** saves the custom theme through the same appearance owner as built-in selection.
- **Contrast.** `checkThemeContrast` computes WCAG 2.1 contrast ratios after compositing
  semi-transparent colors over their background: `foreground` on `background`, `card` and
  `popover`, `primary-foreground` on `primary`, and `terminal-fg` on `terminal-bg` (at least
  4.5:1, WCAG AA for text); `foreground-subtle`, `brand` and the editor source-set colors
  (`icon-blue`, `success`, `warning`, `destructive`) on `background` (at least 3:1, the level the
  built-in palette keeps for secondary text and accents); `foreground-subtlest` on `background`
  (at least 2:1, for placeholders and hints). Tokens a theme leaves out use the built-in values. Each failing pair is
  listed as a warning ("Text on background (dark): 2.9:1, needs 4.5:1"). Warnings never block
  applying; the user decides.
- Accent (`data-accent`) and increased contrast keep working on top of a theme. The theme's values
  are inline variables on the root element, so the tokens owned by those preferences are left out
  of the inline set while they are active: with an accent other than Default, `brand`, `primary`,
  `primary-foreground`, `ring` and `input-border-focused` come from the accent; with increased contrast
  (except on `high-contrast`, which already supplies AAA tokens), `foreground`, `foreground-subtle`,
  `foreground-subtlest`, `border`, `border-hover`, `card-border`, `input-border`, `input-border-hover`,
  `ring` and `warning` come from the contrast rules.

## Legibility gate

`checkThemeLegibility` (`packages/shared/src/color-themes-legibility.ts`, ledger row 2115, clean-room: the
thresholds are WCAG facts) adds a stricter, resting-surface check next to `checkThemeContrast`:

- **AA text:** `foreground` and `foreground-subtle` need 4.5:1 on each resting surface the theme (or the
  built-in contrast table) defines: `background`, `card`, `popover`, `sidebar`, `panel`, `header`, `menu`,
  `input`.
- **AAA for the high-contrast variant:** with level `aaa` the same pairs need 7:1. The `high-contrast`
  built-in meets it in both appearances.
- **Hover distinction:** the `hover` fill composited over every resting surface must differ from it by at
  least 1.15:1; a theme without `hover` is not checked, nothing is invented.
- `legibilityVerdict` returns `ok`, `warn`, or `refuse` (text under 3:1, which nobody can read). Settings
  shows the gate's messages for a custom or imported theme in the existing warning list; the user still
  decides, as before. Imported VS Code, JetBrains and Nova themes flow through the same editor and list.

Built-in hover fills (row 2115): the full-theme builder's `hover` overlay is 10% ink in light and 9%
ink in dark, so every token-setting built-in theme (`default` sets none) clears 1.15:1 against
every resting surface in both appearances with no gate warning; the stylesheet's own hover fills
(`.theme-orvlet-light` 10% of #252525, `.theme-orvlet-dark` 8% white) clear it as well, and the
`default` neutral-200 hover (light) and 10% white `surface-hover` (dark) were measured above 1.15:1 by
hand. `themeLegibility.row2115.test.ts` asserts all of this, replacing the old 1.08 ratchet. The
selection and `surface-hover` fills were not changed.

In Settings the AAA level is used for a custom or imported theme while the high-contrast level is in
effect (Contrast set to Increased, or the device asks for more contrast); otherwise AA. Warnings never
block Apply (an imported theme with unreadable text still applies, with the list shown), and
`crossEditorImportApply.test.tsx` renders that list for an imported theme.

Executed: `themeLegibility.row2115.test.ts` 7 of 7 and `colorThemes.test.ts` 12 of 12 pass;
`crossEditorImportApply.test.tsx` 5 of 5 pass. Not run: a real Electron Settings page with an imported theme.

## Theme slots (ledger row 2121)

Clean-room; Orvlet keeps its model (one color theme carrying a light and a dark token set, contrast
rules on top) and adds the visibility the row asks for.

- **Mode and contrast move within the theme.** Light, Dark or System (`themePreference`) picks the
  appearance; Contrast (System, Standard, Increased) picks the level. Neither changes the chosen
  color theme (the theme family). `resolveThemeSlot` in `packages/shared/src/appearance-preferences.ts`
  maps (mode, contrast, device) to `{ appearance, level: default | high }`.
- **Current on this device.** Settings > Appearance > Color theme starts with a read-only row, for example
  "Dark, high contrast · Odyssey", from the live root appearance, the contrast preference and the
  device's `prefers-contrast` setting.
- **Unavailable theme warning.** If the stored `colorTheme` is an id this build does not have, or `custom`
  without a valid theme file, normalization uses the default theme and reports the stored id in the
  read-only `unavailableThemeId` field (bounded to 80 characters, control characters removed, accepted but
  ignored by the write schema, dropped when preferences are normalized again). Settings shows "The saved
  theme "<id>" is not available in this version, so <theme> is used. Choose a theme to replace it."
  Nothing else in the user's appearance data is reset.

- **Per-slot themes (row 2121).** Six optional ids, `slotThemes["light-default" | "light-high" | "dim-default" | "dim-high" | "dark-default" | "dark-high"]`, each a built-in theme id or `custom`. The slot in use comes from `resolveThemeSlot` (mode x
  contrast, System following the device); `effectiveColorTheme` returns the slot's own theme, else the chosen
  `colorTheme` (the family). `colorThemeVariables` applies it, so the first frame (stored preferences) and a live
  mode or contrast change pick the same theme. Settings > Appearance > Color theme has "Theme for <slot>"
  rows ("Same as the theme above" by default). A slot id this build cannot use is dropped from `slotThemes` and
  reported once in the read-only `unavailableSlotThemes` (ids bounded to 80 characters and cleaned like
  `unavailableThemeId`); Settings shows "The saved dark, high contrast theme "<id>" is not available in this
  version, so <theme> is used there." The write schema refuses an unknown slot id and accepts the read-only
  notice so a round trip validates.
- The Contrast control reads System / Default / High (stored values `system`, `standard`, `increased` are unchanged).

Plugin theme ids are not part of this notice.

Executed: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/themeSlots.row2121.test.ts
packages/ui/test/colorThemes.test.ts`: 17 tests, 17 pass; `pnpm exec tsc -b packages/shared packages/ui packages/web
packages/desktop packages/server`: no errors. Not run: the Settings rows in a real window.

## Seasonal and holiday themes (ledger row 1707)

Optional color themes for the four seasons and five holidays, available to the desktop app and to
the CLI terminal UI (`specs/tui-retro-look.md`, "Seasonal and holiday themes"). All palettes are
original; no asset, logo or image is used, only token colors.

- **Ids.** `spring`, `summer`, `autumn`, `winter`, `halloween`, `winter-holidays`, `new-year`,
  `valentines`, `lunar-new-year` (`SEASONAL_THEME_IDS`, `@orvlet/shared/seasonal-themes`). They are
  extra `colorTheme` values: a user can choose any of them manually in Settings > Appearance >
  Color theme, exactly like a built-in. They are not part of `BUILT_IN_COLOR_THEMES` (that list
  and its order are pinned) and not of the Nova-grade curated set.
- **Automatic switching.** A separate boolean `autoSeasonalThemes` (default off, absent = off;
  Settings > Appearance > Color theme > "Switch themes with the season"). Off: the theme in use is
  always the user's choice (slot theme, else `colorTheme`), whatever the date. On: the theme for
  the local date replaces the user's choice (also a per-slot choice and a custom theme), because
  the user asked for it; turning it off restores the saved choice, which is never rewritten.
  Automatic switching never writes `colorTheme` or `slotThemes`.
- **Date rules** (`seasonalThemeForDate`, pure, local calendar date, no network). Holidays win
  over seasons: Halloween Oct 24-31; winter holidays Dec 15-28; new year Dec 29-Jan 3; Valentine's
  Day Feb 10-14; Lunar New Year from 3 days before to 6 days after the new-year day. On an
  overlap Lunar New Year wins, except February 14 which is Valentine's Day. Otherwise the season
  by month, northern hemisphere: spring Mar-May, summer Jun-Aug, autumn Sep-Nov, winter Dec-Feb.
  Lunar New Year dates come from a built-in table (`LUNAR_NEW_YEAR_DATES`, 2026-2040); outside
  the table no Lunar New Year theme is selected automatically (the manual theme still exists).
- **Quality bar.** Every seasonal theme sets the full token map in both appearances (built by the
  same `fullTheme`), passes `checkThemeContrast` and the AA `checkThemeLegibility` gate
  (`packages/ui/test/seasonalThemes.test.ts`), so text is at least 4.5:1 on every resting surface.
  Increased contrast, accent and `prefers-reduced-motion` keep working on top: themes only set
  colors, never motion or behavior.
- **State ownership.** `appearancePreferences` (settings file) owns `colorTheme`,
  `autoSeasonalThemes`; the active theme is derived at apply time by `effectiveColorTheme(prefs,
  slot, now)`. The date is read where the theme is applied; there is no timer.
- **Acceptance.** (1) Default preferences on any date produce Clean. (2) With the switch on,
  2026-10-31 produces Halloween, 2027-02-06 Lunar New Year, 2026-12-25 winter holidays, 2026-07-04
  summer; with it off the same dates produce the saved theme. (3) A manual `halloween` choice with
  the switch off is used in July. (4) Every seasonal palette passes the contrast tests.

## Application

`applyColorTheme(tokens, root)` (`packages/ui/src/lib/colorThemes.ts`) sets `--color-<token>` on
the root element for the resolved appearance and removes the variables it set before; it runs
when the theme, the custom theme or the resolved light/dark appearance changes, and before first
paint from the mirrored `localStorage` value like the other appearance preferences.

First paint uses a boot theme record (`packages/ui/src/lib/bootTheme.ts`): every theme or
appearance application snapshots the applied classes, color variables and root attributes to
`localStorage` (`orvlet-boot-theme`); a pre-paint boot script (`packages/desktop/src/renderer/public/boot-theme.js`
and `packages/web/index.html`) paints that record before the bundle loads, and `applyBootTheme()`
re-applies it before React's first render (computing it from the mirrored theme, `preferDimForSystemDark`,
and appearance values when no record exists yet or when `themePreference` is `"system"` and the live OS
appearance no longer matches the cached record). Launching or reloading in `System` mode while the OS
is Dark with `preferDimForSystemDark` enabled therefore paints **Dim** on frame one with zero flash.

### Native window chrome appearance sync (Electron and `OrvletMac`)

`useDesktopNativeThemeSync` (`packages/ui/src/root/useDesktopNativeThemeSync.ts`) synchronizes the
user's Light, Dim, Dark, and System choice to `platform.setTitleBarTheme` (Electron `nativeTheme`
and `OrvletMac`'s AppKit `NSWindow.appearance` via `NativePlatformActions.setTheme`).

- **Narrow capability gate:** sync runs when `enabled` (`hasEnteredNativeThemeSyncSurface` in
  `Root.tsx`, preserving startup frame rendering before the workspace or settings surface is shown)
  and `supportsNativeThemeSync ?? Boolean(isDesktop || isMacDesktop)` are both true. `OrvletMac`
  supplies `isMacDesktop: true` without setting `isDesktop: true`; plain browser web
  (`isDesktop: false, isMacDesktop: false`) never calls `setTitleBarTheme`.
- **Dim mapping:** `system` forwards `"system"`, Light (`light` / `orvlet-light`) forwards `"light"`,
  and both Dark (`dark` / `orvlet-dark`) and Dim (`dim` / `orvlet-dim`) forward `"dark"` so native
  titlebar and window chrome stay dark while Orvlet's `.theme-orvlet-dim` /
  `data-theme-appearance="dim"` tokens paint the Dim surface palette.

## Verification

- `packages/ui/test/useDesktopNativeThemeSync.test.tsx`: verifies Light, Dark, Dim (mapped to dark
  native chrome), and System sync across `isDesktop: true`, `isDesktop: false, isMacDesktop: true`
  (`OrvletMac`), explicit `supportsNativeThemeSync`, startup gate deferral, and plain browser web
  (`isDesktop: false, isMacDesktop: false`, no sync).

- `packages/shared/test/colorThemesContrast.test.ts`: automated mathematical WCAG 2.1 contrast gate across every built-in and seasonal theme in Light, Dim, and Dark, verifying primary/secondary/tertiary text, `input-border` (>= 3.2:1 on elevated/new/seasonal), `ring`, `primary-foreground`, semantic signals, terminal legibility, 4-tier surface elevation ladder, `selected` vs `hover` contrast, `skyline` chroma cap, `high-contrast` achromatic Dim, Dim synthesis for legacy custom themes, all 5 custom accent presets, `[data-contrast="more"]` cascade tokens, switch track contrast, and dark destructive badge contrast.
- `packages/ui/test/colorThemes.test.ts`: token list against `DESIGN.md`, value validation
  (injection attempts refused), file parsing errors, contrast math (known pairs), built-ins pass,
  Clean's and Odyssey's exact light/dark anchor tokens and default-selection normalization, a poor theme
  warns, normalization keeps other appearance fields, tokens owned by an accent or increased
  contrast are left out, and applying and clearing variables on a root element.
- `tests/fixtures/theme-matrix-real-app.row1598.mjs` (source Electron app, isolated profile,
  `lane.sh app`): switches every built-in theme x Light/Dark through Settings → Appearance only
  and screenshots one workspace holding the sidebar, a chat reply with a code block, the side
  pane editor with a selection, the Changes diff and the bottom terminal's ANSI sample — wide
  editor, wide diff, inactive (window blurred) and narrow — recording the applied root tokens
  and the measured contrast of rendered text per combination. The visual comparison against
  the Nova benchmark is the owner's sign-off; the fixture produces the matrix, not a verdict.

## Curated built-in quality bar (benchmark: Panic Nova)

Nova is the design benchmark for coherence, not a source to copy: it ships only four
built-in themes, separates Window and Editor themes, can switch themes automatically
with the system appearance, and lets a theme declare its interface style, vibrancy and
system-accent use while styling window/titlebar (including inactive), buttons, text
fields, document surfaces, syntax scopes and the terminal from one theme file
(help.nova.app/settings/theme, docs.nova.app/extensions/themes). Orvlet keeps its own
original names and values and its simpler one-theme model — one color theme carrying a
light and a dark token set, with System/Light/Dark choosing between them — because the
editor, diff and chat surfaces already derive from the same semantic tokens
(`packages/ui/src/file-editor/codemirror/theme.ts` mixes its whole syntax palette from
`--color-*`, and `packages/ui/src/terminal/terminalTheme.ts` reads the
`--color-terminal-*` variables). A second window-vs-editor theme picker is not planned.

The built-in set stays small and curated — quality over quantity: `clean`, `odyssey`, `default`, `slate`,
`paper`, `forest`, `midnight`, `dusk`, `ocean`, `high-contrast`. Existing ids never
change, so saved preferences stay valid.

The owner approved this set as the Nova-grade curated set on 2026-10-27 after reviewing the
72-screenshot matrix (ledger row 1598; receipts `1598-theme-matrix-20261020` and
`1598-inactive-contrast-20261021`). The approval is additive: every id above stays, in registry
order, and `default` still sets nothing; on 2026-11-09 `clean` was added at the head of the registry as
the new default selection (`odyssey` follows it, unchanged); no theme is
removed, renamed or reordered by the approval, and saved choices need no migration. The matrix
observation that the bottom terminal can keep a light pixel background in some dark themes is
kept exactly as presented; the approval does not change it, and the per-theme
`terminal-bg`/`terminal-fg` tokens stay as defined. `packages/ui/test/colorThemes.test.ts` pins
the ordered ids, display names and matrix anchor tokens so silent drift fails a test.

Each non-`default` built-in sets every token
group below in both appearances instead of relying on subsets, so no surface silently
falls back to Default:

| Group | Required tokens | Surfaces they decide |
| --- | --- | --- |
| Chrome | `background-alt`, `background-win-alt`, `header`, `sidebar`, `panel`, `border` | Window frame, sidebar, workbench toolbar (DESIGN.md: one chrome surface, frame top border is the only seam) |
| Content | `background`, `foreground`, `foreground-subtle`, `foreground-subtlest`, `card`, `popover`, `menu`, `input` (+ their borders/hover/focused partners) | Conversation frame incl. workspace header and tab strip, editor document (`meta.document` equivalent), menus, fields |
| Editor source set | `icon-blue`, `success`, `warning`, `destructive`, `brand` | The whole derived syntax palette (`--ed-*`), selection, current line, git gutter colors |
| Terminal | `terminal-bg`, `terminal-fg`, `terminal-cursor`, `terminal-cursor-accent`, `terminal-selection`, `terminal-selection-inactive`, the 16 `terminal-*` ANSI colors | Bottom and side-pane terminals |
| Status/diff | `success`, `warning`, `destructive` (+ foregrounds), `diff-added`, `diff-removed` (+ foregrounds), `find-highlight`, `find-highlight-active` | Review/diff, find, badges |

`checkThemeContrast` also covers terminal text (`terminal-fg` on `terminal-bg`, 4.5:1)
and each editor source-set color on `background` (3:1, matching the secondary-text
bar); `packages/ui/test/colorThemes.test.ts` requires every built-in to set the full
token map and pass every pair in both appearances. Inactive-window chrome stays native
(traffic lights/platform caption), and vibrancy follows whatever translucency a theme
puts in `background-alt`; neither gets a new per-theme switch until a platform owner
exists for it.

## Real-app run (second pass)

ROWS=2115 and ROWS=2121 pass: hover contrast of every selectable built-in theme in light and dark is at least 1.17:1; slot themes, the Current on this device row and both unavailable-theme warnings. The run found that the unavailable notice was lost when the settings snapshot was normalized twice; normalization now carries it and `stripThemeNotices` removes it before anything is stored.

## Agent live theme restyling, sandboxed local CSS and background images (WS-2E)

An agent or local user may publish named local themes with optional sandboxed custom CSS and local background images, and switch the active theme or appearance live in Orvlet without touching remote networks.

### Sandboxed local CSS (`packages/shared/src/custom-theme-css.ts`)

- **Size bound.** Custom CSS is capped at 100,000 bytes (`CUSTOM_THEME_CSS_MAX_BYTES`).
- **Static network and script refusal.** `validateCustomThemeCss` tokenizes CSS comments, strings, escapes, `url(...)`, at-rules and legacy functions and statically refuses:
  - `@import` (including obfuscated comments or CSS hex escapes such as `@\69mport`)
  - `image-set(` and `src(`
  - `expression(`, `behavior:`, `-moz-binding`, and `</style` tag injection
  - Any `url(...)` targeting `http://`, `https://`, `//`, `ftp:`, `file:`, `javascript:`, `vbscript:`, `blob:`, relative URLs, or non-raster `data:` URIs (including `data:image/svg+xml` and `data:text/html`)
  - CSS backslash escapes inside `url(...)` or at-rule names
- **Permitted URLs.** Only `#fragment` SVG/anchor references, `data:image/(png|jpeg|jpg|webp|gif);base64,...` raster data URIs, and `var(--theme-background-image)` are allowed.
- **Defense in depth.** The renderer (`packages/ui/src/lib/customThemeCssRuntime.ts`) re-validates custom CSS before updating its single `<style id="orvlet-custom-theme-css">` element and drops invalid CSS cleanly without resetting other preferences.
- **Contrast preservation.** Published themes with custom tokens still run through `checkThemeContrast` and `checkThemeLegibility`; WCAG warnings are surfaced to the caller and shown in confirmation sheets and Settings without fabricating contrast overrides.

### Local published theme store (`packages/services/src/theme/customThemeStore.ts`)

- Named themes live under `{dataRoot}/themes/<themeId>.json` alongside optional local background images `<themeId>.{webp,png,jpg,jpeg}` (up to 16 MiB).
- Every publish validates `themeId` (`^[a-z0-9][a-z0-9-]{0,62}$`, refusing built-in, seasonal and reserved names), validates theme tokens and optional CSS, checks local background files with `O_NOFOLLOW | O_NONBLOCK` regular-file checks and image magic-byte verification (rejecting symlinks, FIFOs and oversized files), writes atomically via a PID-scoped staging file (`wx` + rename), and returns a `revert()` handle if selecting the theme fails.
- Directory listing examines at most 32 eligible JSON files, in filename order, and reads at most 2 MiB of aggregate JSON payload. Broken JSON still consumes its read budget. Listing validates background assets by file type, size and signature without reading their payloads.

### Agent MCP tools (`theme_read`, `theme_set`) and bridge gating

- `orvlet mcp serve` exposes `theme_read` (read-only) and `theme_set` (mutating) over the local MCP bridge (`theme.registryRead`, `theme.registrySet`), preserving the existing CLI `theme.read`, `theme.set` and `theme.clear` methods unchanged.
- `theme_read` returns the active theme id, active appearance, built-in and seasonal theme ids, published themes summary (`id`, `name`, `hasCss`, `hasBackground`), optional full published theme when `themeId` is specified, `themesDir`, `colorRoles` (`THEME_TOKEN_NAMES`), and `guide` (stable Orvlet selectors and local-only CSS rules).
- `theme_set` accepts `{ themeId?, theme?, appearance?, caller_task_id? }` (mapped to `{ themeId?, theme?, appearance?, callerTaskId, viaAgent: true }` over the bridge; at least one of `themeId` or `appearance` is required; `theme` requires `themeId`).
  - **Live-turn gating (unconditional).** Every agent `theme_set` / `theme.registrySet` call MUST resolve a non-empty `callerTaskId` (from `caller_task_id` or the MCP server's bound `--task-id` / `ORVLET_MCP_TASK_ID`). Missing or blank `callerTaskId` is refused immediately in both `orvlet mcp serve` (`theme-tools.ts`) and Main (`mcpBridgeThemeRegistrySetParamsSchema` when `viaAgent: true`, plus unconditional enforcement in `mcpBridgeTheme.ts`) before reading themes or opening any confirmation sheet. Main verifies that `callerTaskId` belongs to a currently live (`running`) turn (refusing ended, failed, stopped, waiting, or unknown caller tasks before prompting) and routes both confirmation and window relay to the owning window of that task.
  - **Main confirmation sheet.** External MCP calls (`viaAgent: true`) always present a native Main confirmation sheet on the caller task's owning window naming the requesting client, target theme/appearance, whether custom CSS or a background image is included, and any contrast warning count. Main refuses when the owning window is unavailable before confirmation or publishing. Declining or timing out leaves the active theme and themes directory unchanged.
- Settings → Appearance → **Color theme** adds custom CSS editing (with live static validation errors) and local background image selection/clearing (`CustomThemeCssControls.tsx`).

### Verification (WS-2E)

- `packages/shared/test/customThemeCss.test.ts`: static CSS blocker (remote URLs, protocol-relative URLs, `@import`, escape obfuscation, `expression(`, `data:image/svg+xml`, `</style>`, 100 KB bound) and safe local `data:image/png;base64,...` / `#id` / `var(--theme-background-image)`.
- `packages/services/test/customThemeStore.test.ts`: `O_NOFOLLOW` symlink refusal, magic-byte background validation, atomic publish/update/rollback, contrast warnings, reserved id rejection.
- `tests/mcp-bridge-theme.ws2e.test.ts` and `apps/orvlet-cli/packages/cli/test/mcp-serve.test.ts`: `theme_read` / `theme_set` over `orvlet mcp serve` + Main bridge controller confirmation, unconditional live-turn gating (missing/blank/non-running `callerTaskId` refused before confirmation), owning-window routing across multiple open windows, and rollback on failure.
