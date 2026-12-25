# Orvlet Design System

Portable design system for AI-assisted UI work in this repository.

This file is meant for coding agents. When generating or editing UI in this repo, follow this file before inventing new visual rules.

## Highest-priority UI constraint

The dedicated `text-ui-*` scale is a mandatory repository-wide constraint for application interface typography:

- UI components must use `text-ui-xl`, `text-ui-lg`, `text-ui-base`, `text-ui-caption`, `text-ui-sm`, or `text-ui-xs`.
- Do not introduce Tailwind's built-in `text-base`, `text-sm`, or `text-xs` for application UI.
- Do not introduce arbitrary UI font sizes such as `text-[13px]` or inline `font-size` values.
- The only content-level exceptions are code, Diff, and terminal rendering that consume their independent numeric font-size settings. Their surrounding controls, labels, headers, and metadata must still use `text-ui-*`.
- Mobile Web editable inputs that must prevent iOS focus zoom use the fixed `text-mobile-input-safe` compatibility token (16px). Do not use it as a general UI hierarchy token.
- There is no display-type exception. The draft heading is ordinary sentence-case `text-ui-xl font-semibold` in the system sans, with no kicker line. Jost stays bundled for the website and brand art only. No interface label uses an arbitrary size, an uppercase transform or letter-spacing.
- Never implement interface font scaling by changing `html` or `document.documentElement.style.fontSize`; update only `--ui-font-size`.

Treat violations of this section as design-system defects, not stylistic preferences.

## Product Character

Orvlet is a desktop-first and web-compatible AI workspace. The interface should feel calm, spacious and quiet: the conversation comes first, chrome second, and nothing is decorative.

**Brand type (amended 2026-11-09, owner direction "clean pro", `specs/clean-pro-ui.md`).**
Interface and chat text use the system sans stack (SF Pro / Inter / Segoe UI) at 14px. Jost
(SIL OFL, bundled under `packages/ui/src/assets/fonts/`) is scoped to the website and brand art
only; the draft heading uses the system sans (amended 2026-12-13, calm retune). Newsreader remains bundled for editorial surfaces but is not used in the
shell; code and technical values use the mono stack. There is no uppercase and no letter-spacing
in product chrome. HAL red is a brand mark (the logo dot), never a focus ring, link, selection
or surface fill. This replaces the earlier rule that paired a mono uppercase kicker, wide-tracked
Jost caps, a 2px HAL red active bar and a red wordmark dot in the shell.

Design for:

- long sessions without fatigue
- clear hierarchy before density: show what matters for the next step and keep the rest one click away
- readable chat and tool output
- keyboard-driven workflows
- desktop and web parity
- macOS, Windows, and Linux compatibility
- internationalization and variable text length
- light and dark themes, each with the app variant already supported by the codebase

Avoid:

- oversized marketing-style spacing
- playful gradients as the default UI language
- bright full-surface brand fills
- ambiguous hierarchy between background, card, and popover surfaces
- borders or boxes where spacing or a tonal step already separates the content
- more than one row of controls around the composer

## Theme Modes

User-facing theme choices are:

- System
- Light Theme (`.theme-orvlet-light`)
- Dim Theme (`.theme-orvlet-dim`, with `.dark` and `data-theme-appearance="dim"`)
- Dark Theme (`.theme-orvlet-dark`)

The default look is **Clean**: calm neutral stone-paper in Light Theme and a deep-space scientific instrument palette in Dark Theme (`#15171F` canvas, `#090A0D` sidebar, `#0F1117` sub-navigation rail, `#1D202A` slate instrument cards, `#222530` elevated menus/popovers, `#F4F4F5` ink, `#B4B4BF` secondary text, `#6E9CFF` primary action with `#0A0D14` ink, `#82B0FF` stellar blue brand/links, and `rgba(122, 168, 255, 0.94)` focus rings). Named color themes other than Clean may draw a panoramic SVG backdrop (`packages/ui/src/assets/backgrounds/themes/<id>-{light,dark}.svg`) behind the workspace; Clean draws none, so the default first screen is a flat canvas. Odyssey stays selectable as its own named theme with HAL Red signals in both appearances.

Bare `light` and `dark` CSS variable sets still exist as fallback foundations, but new UI should be validated against the app light and dark themes (`.theme-orvlet-light`, `.theme-orvlet-dark`) as the active experiences.

**Color themes** (`specs/themes.md`) change only the semantic color tokens of this document inside
the chosen light, dim, or dark appearance: 36 built-in themes (Clean — the default selection — plus Odyssey, Default, Slate, Paper, Forest, Midnight, Dusk, Ocean, High contrast, Blueberry, Cappuccino, Moonlight, Skyline, Catalog, Water Bearer, Graphite, Sage, Amber, Terracotta, and 16 curated developer palettes: Tokyo Ink, Nordic Frost, Retro Groove, Velvet Rose, Pastel Mocha, Moss Paper, Mirage Gold, Vampire Plum, Solstice Teal, Obsidian Citrus, Neon Twilight, Studio Graphite, Mint Obsidian, Charcoal Apricot, Inky Paper, and Wave Indigo), 9 seasonal themes,
or a user theme file whose keys are the token names below without `--color-` and whose values are
plain CSS colors. Users can also independently mix and match any **Code theme** and **Code appearance** (`match-app`, `light`, `dim`, or `dark`) for the file editor, diff viewer, and fenced code blocks without altering App chrome. They are applied as inline variables on the root element and checked for text
contrast (4.5:1 for body text, syntax tokens, and primary buttons, 3:1 for secondary text and interactive borders, 2:1
for hints) with a visible warning. Components must keep using the
tokens so every theme applies to them.

### Appearance preferences

Settings → Appearance changes a small set of root-level hooks, never individual components:

- **Accent** (`html[data-accent]`: `default`, `blue`, `purple`, `green`, `orange`, `pink`) overrides
  `--color-brand`, `--color-primary`, `--color-primary-foreground`, `--color-ring`,
  `--color-accent`, and contrast-verified `--color-switch-track-checked` inside
  `.theme-orvlet-light` / `.theme-orvlet-dim` / `.theme-orvlet-dark`. Every accent keeps at least WCAG AA
  contrast (4.5:1) for `--color-primary-foreground` on `--color-primary` and for `--color-brand` text on
  `--color-background` and `--color-card`, and at least 3.0:1 non-text contrast for
  `--color-switch-track-checked` against both `--color-card` and the `#FFFFFF` switch thumb (checked in
  `packages/ui/test/personalPreferences.test.ts`).
- **Contrast** (`html[data-contrast="more"]`, set for `increased`, or for `system` when
  `prefers-contrast: more` matches) strengthens `--color-foreground-subtle`,
  `--color-foreground-subtlest` and the border tokens. Components keep using the same tokens.
- **Reduce motion** (`html[data-reduce-motion="reduce"]`, set for `on`, or for `system` when
  `prefers-reduced-motion: reduce` matches) shortens CSS animations and transitions to effectively
  zero. The operating system setting always wins; Orvlet never forces motion the system reduced.
  CSS cannot stop script-driven scrolling, so a `scrollIntoView`/`scrollTo` call passes
  `behavior: scrollBehavior()` (`packages/ui/src/hooks/usePrefersReducedMotion.ts`), which is `"auto"`
  (an instant jump) under either signal and `"smooth"` otherwise. New code does not hard-code `"smooth"`; the few
  older call sites that still do are converted as their areas are touched.
- **Transcript width** (`html[data-transcript-width]`: `narrow`, `medium` default, `wide`) caps the
  conversation column through the `conversation-content-width` class only
  (`specs/task-quick-actions.md` §6).
- **Fonts** set `--font-sans` (interface and chat) and `--font-mono` (code, diffs and inline code)
  on the root element to a system font stack. The default `--font-sans` is already the system stack. No font file is downloaded; a font that is not
  installed falls back to the next family in its stack. Terminal font stays its own setting.

## Color Palette

### Core semantic colors

- **Brand**: `--color-brand`
  Use for key emphasis, important links, active indicators, and brand-accented actions. Never use as a full-page background.
- **Icon Blue**: `--color-icon-blue`
  Use for browser-style links and blue icon emphasis that follows the Figma `icon/blue` role. Keep file-type icons on their own descriptor colors.
- **Accent Surface**: `--color-accent`
  Use for weak emphasis blocks, selected highlights, and low-intensity branded surfaces.
- **Background**: `--color-background`
  Default page and app workspace background.
- **Background Alt**: `--color-background-alt`
  Alternate page region background when the layout needs a soft separation.
- **Background Win Alt**: `--color-background-win-alt`
  Window-chrome alternate background (the opaque partner of Background Alt on platforms without translucency).
- **Header / Panel / Sidebar**: `--color-header`, `--color-panel`, `--color-sidebar`
  Structural layout surfaces only. Do not reuse as generic card colors.
- **Surface**: `--color-surface`
  Low-elevation container surface.
- **Surface Hover**: `--color-surface-hover`
  Hover state for low-elevation surfaces.
- **Card**: `--color-card`
  Standard content card background.
- **Card Selected**: `--color-card-selected`
  Selected or active card background.
- **Popover**: `--color-popover`
  Dialog, popover, and floating panel background.
- **Menu**: `--color-menu`
  Dropdown and menu surface.
- **Menu Hover**: `--color-menu-hover`
  Hover state for menu items.
- **Input**: `--color-input`
  Default editable field background.
- **Input Focused**: `--color-input-focused`
  Focused editable field background.

### Text colors

- **Text Primary**: `--color-foreground`
  Main reading text.
- **Text Secondary**: `--color-foreground-subtle`
  Metadata, descriptions, supporting labels.
- **Text Tertiary**: `--color-foreground-subtlest`
  Placeholders, weak hints, disabled-adjacent copy.
- **Text Inverse**: `--color-foreground-inverse`
  Text on dark, branded, or state-colored fills.

### Border colors

- **Border**: `--color-border`
  Default border and separator.
- **Border Hover**: `--color-border-hover`
  Hovered border state.
- **Card Border**: `--color-card-border`
- **Popover Border**: `--color-popover-border`
- **Input Border**: `--color-input-border`
- **Input Border Hover**: `--color-input-border-hover`
- **Input Border Focused**: `--color-input-border-focused`
- **Control Border**: `--color-control-border` (derived: foreground at 20%; hover `--color-control-border-hover`, foreground at 32%)
  Quiet perimeter for controls whose label or glyph identifies them (outline buttons, Select triggers, segmented tracks, chips) and for the composer card at rest. Increased contrast and the High contrast theme map it back to `--color-input-border`. Text fields, textareas, checkboxes, radios and switch tracks keep `--color-input-border` (`>= 3:1`).
- **Control Hover**: `--color-control-hover` (derived: foreground mixed 12% into `--color-card`, opaque)
  Hover and open fill for outline buttons and chips that rest on `bg-card`. It is a clear tonal step from the card (1.33:1 Light, 1.35:1 Dim, 1.34:1 Dark), where a translucent `bg-hover` over the canvas was barely different from the card in Dim (1.04:1) and Dark (1.10:1). Text on it keeps AA: foreground >= 7.7:1 and `foreground-subtle` >= 5.3:1 in all three Clean appearances.

### Legacy colour aliases (interim)

Components copied from shadcn used `text-muted-foreground`, `bg-muted` and `border-outline`, which had no theme
colour, so helper text printed at full strength and panels got no fill. Until every use is converted, each theme block
maps them to the real tokens:

- `--color-muted` → `--color-surface`
- `--color-muted-foreground` → `--color-foreground-subtle`
- `--color-outline` → `--color-border`

New code uses the real names (`bg-surface`, `text-foreground-subtle`, `border-border`). The scan test
`packages/ui/src/components/ui/__tests__/legacyColorUtilities.test.ts` keeps a per-file baseline of the old names and
fails when a file gains a use; lower the baseline when you convert one. The rendered result of the alias (panels gain
a light fill, helper text dims) still needs a screenshot pass of Settings, tool-call blocks and dialogs in Light, Dark
and Dim before the alias counts as reviewed.

### Semantic feedback colors

- **Success**: `--color-success` with `--color-success-foreground`
- **Warning**: `--color-warning` with `--color-warning-foreground`
- **Destructive**: `--color-destructive` with `--color-destructive-foreground`
- **Idle-time task**: `--color-idle-task` with `--color-idle-task-surface`
  Use only for idle-time queue and paused tags so they remain visually distinct
  from the green scheduled-task treatment.
- **Diff Added**: `--color-diff-added` with `--color-diff-added-foreground`
- **Diff Removed**: `--color-diff-removed` with `--color-diff-removed-foreground`

Use semantic colors only for actual semantic states. Do not borrow success, warning, or destructive colors just to make a block feel louder.

### Blocking interaction colors

- **Ask Interaction**: `--color-interaction-ask-surface`, `--color-interaction-ask-foreground`, `--color-interaction-ask-fill`
  Legacy compatibility tokens for `AskUserQuestion`; waiting badges no longer use a separate blue treatment.
- **Confirmation Interaction**: `--color-interaction-confirmation-surface`, `--color-interaction-confirmation-foreground`
  Use for all waiting badges, including `AskUserQuestion`, permission, and `ExitPlanMode`.

Waiting badges use one green confirmation treatment so identical waiting copy does not appear as different states. Do not substitute `--color-success` for a waiting confirmation.

### Workflow timeline colors

The dynamic-workflow timeline draws with a feature-scoped token family:

- **Rule**: `--color-workflow-rule`
  Sub-hairline for repeated furniture. Weaker than `--color-border`; do not use it as a
  general separator.
- **Trace / Trace Strong**: `--color-workflow-trace`, `--color-workflow-trace-strong`
  Rail and arc stroke ramp: not yet taken vs control has passed. The marching segment
  overlays `--color-warning` dashes; there is no third stroke colour.
- Station lamps and agent pills use the semantic status colours (`--color-success`,
  `--color-warning` for running, `--color-destructive`); agent avatars use the fixed nine-color HEX palette,
  assigned by instance index (name hash fallback), and never encode status.
- A compile-feedback row (a script that did not compile, so nothing ran) uses a hollow lamp:
  `--color-warning` while it is the latest draft, `--color-foreground-subtlest` once a newer
  draft exists. Never `--color-destructive`, which on this feature belongs to a run that errored.

### Overlay and utility colors

- **Toast**: `--color-toast`
- **Tooltip**: `--color-tooltip`
- **Tooltip Text**: `--color-tooltip-foreground`
- **Tooltip Tag**: `--color-tooltip-tag`
- **Tooltip Tag Text**: `--color-tooltip-tag-foreground`
- **Tag**: `--color-tag`
- **Find Highlight**: `--color-find-highlight`, `--color-find-highlight-active`
  Use only for in-page/text search result highlights. The base token marks all matches; the active token marks the currently selected match.
- **Hover**: `--color-hover`
- **Selected**: `--color-selected`
- **Primary**: `--color-primary`
- **Primary Foreground**: `--color-primary-foreground`
- **Secondary**: `--color-secondary`

### Terminal colors

The terminal reads its own token family (`packages/ui/src/terminal/terminalTheme.ts`); color themes set the whole family so terminals match the app instead of forcing one fixed palette:

- **Terminal Background / Text**: `--color-terminal-bg`, `--color-terminal-fg`
- **Terminal Cursor**: `--color-terminal-cursor`, `--color-terminal-cursor-accent` (text under a block cursor)
- **Terminal Selection**: `--color-terminal-selection`, `--color-terminal-selection-inactive`
- **Terminal ANSI**: `--color-terminal-black`, `--color-terminal-red`, `--color-terminal-green`, `--color-terminal-yellow`, `--color-terminal-blue`, `--color-terminal-magenta`, `--color-terminal-cyan`, `--color-terminal-white`, and the bright partners `--color-terminal-bright-black`, `--color-terminal-bright-red`, `--color-terminal-bright-green`, `--color-terminal-bright-yellow`, `--color-terminal-bright-blue`, `--color-terminal-bright-magenta`, `--color-terminal-bright-cyan`, `--color-terminal-bright-white`

The file editor's syntax palette (`packages/ui/src/file-editor/codemirror/theme.ts`) is mixed from the semantic tokens above. A color theme may instead set any of these optional syntax tokens, one per palette slot; built-in themes leave them unset:

- **Editor Syntax** (optional): `--color-syntax-keyword`, `--color-syntax-string`, `--color-syntax-string-special`, `--color-syntax-value`, `--color-syntax-constant`, `--color-syntax-type`, `--color-syntax-function`, `--color-syntax-property`, `--color-syntax-parameter`, `--color-syntax-tag`, `--color-syntax-comment`, `--color-syntax-punctuation`, `--color-syntax-meta`

## Color Usage Rules

- Use semantic tokens, not raw one-off color values.
- Prefer `bg-background + text-foreground` for page roots.
- Prefer `bg-card` or `bg-surface` for normal content containers.
- Prefer `bg-popover` or `bg-menu` for overlays; pair with `border-popover-border` or `border-border`.
- Prefer `bg-hover` for generic hover and `bg-selected` for selection.
- Prefer `bg-primary text-primary-foreground` for the default primary button.
- Separate content with spacing and text hierarchy first; add a border or colour only when those cannot do it.
- Keep brand color usage sparse and intentional.
- Never mix `bg-background`, `bg-card`, and `bg-surface` without a clear layering reason.
- Never replace semantic tokens with ad hoc values like `text-white/60`, `border-white/10`, or arbitrary neutral alpha fills.

- `DesktopWindowFrame` uses `bg-background-alt` on macOS desktop. Windows, Linux, and Web keep `bg-background-win-alt`; child surface colors remain independent.
- The whole window is one opaque surface without translucent vibrancy bleed. `DesktopWindowFrame` paints `bg-background`; chrome elements use the stepped neutral ladder (`sidebar < panel < canvas < card < popover`, detailed in "Clean pro direction" below) with 1px hairline dividers between panes. Never paint translucent `bg-background-alt` surfaces behind chrome: over macOS vibrancy they pick up wallpaper colour and drift.
- Keep the workspace toolbar uncluttered: it holds only the Chat/Code selector and the Chat layout menu. Project tools (Files, Find in files, Changes, Terminal, Run and Debug, Preview) are direct cards in the side pane's Tools landing alongside the other pane starters, each pressed while its pane is open. Add new project tools to that landing rather than as toolbar buttons or a toolbar menu; do not hide tools behind a nested More menu there.
- Linux desktop uses a `16px` outer window-shell radius. Keep the shell radius and compositor clip path equal; maximized windows use `0px`. The earlier `12px` floating workspace panels with a `4px` inset are replaced by one canvas (phase 2a, "Clean pro direction").

## Typography

### Font families

- **UI Sans**: use the app's default `font-sans` stack (the system sans: `-apple-system`, `BlinkMacSystemFont`, `"Inter Variable"`/`Inter`, `"Segoe UI"`, `system-ui`) for almost all interface text. Jost is not a UI face; it is scoped to the website and brand art.
- **UI Mono**: use `font-mono` for paths, commands, code, identifiers, shortcuts, commit hashes, model IDs, and terminal-like data.

### UI font tokens

All interface typography must use the dedicated `text-ui-*` scale. The Appearance setting controls `--ui-font-size`, whose default is `14px`:

| Token             | Formula                           | Default                            | Line height |
| ----------------- | --------------------------------- | ---------------------------------: | ----------: |
| `text-ui-xl`      | `--ui-font-size + 6px`            |                               20px |        28px |
| `text-ui-lg`      | `--ui-font-size + 2px`            |                               16px |        24px |
| `text-ui-base`    | `--ui-font-size`                  |                               14px |        20px |
| `text-ui-caption` | `--ui-font-size - 1px`            | 13px (alias of sm; no new uses)    |        18px |
| `text-ui-sm`      | `max(12px, --ui-font-size - 1px)` |                               13px |        18px |
| `text-ui-xs`      | `max(12px, --ui-font-size - 2px)` |                               12px |        16px |
| `text-ui-2xs`     | `max(12px, --ui-font-size - 2px)` |                               12px |        16px |

Line heights are unitless ratios (`--text-ui-*--line-height`), so they scale with `--ui-font-size`; the pixel values are at the 14px default.

Nothing in the interface drops below 12px. Helper text and metadata use `text-ui-sm` (13px). `text-ui-xs`
(12px) is for badges, counters and keyboard hints only, set apart by muted ink and `tabular-nums`. `text-ui-2xs` is reserved strictly for
graph **axis furniture** — timebase tick labels, channel codes, and unit suffixes in the workflow
timeline — never for content, labels, or metadata. Treat any other use as a design-system defect.

`text-mobile-input-safe` is a fixed 16px platform-compatibility token. It is
reserved for editable controls on mobile Web surfaces where iOS focus zoom must
be prevented, and therefore does not scale with `--ui-font-size`.

- Changing the interface font size updates only `--ui-font-size`; never mutate the root `html` font size.
- Icons, spacing, radii, and other `rem`-based geometry must not scale with the interface font setting.
- Code, Diff, and terminal content retain their independent font-size settings; only their surrounding interface controls use `text-ui-*`.
- Mobile Web inputs that require the iOS 16px focus-zoom floor use `text-mobile-input-safe`.

### Type roles

The `text-ui-*` scale expresses stable semantic roles. Choose a token by content role rather than by isolated visual preference:

| Token             | Primary roles                                                                                                |
| ----------------- | ------------------------------------------------------------------------------------------------------------ |
| `text-ui-xl`      | Markdown `h1`, page titles and equivalent first-level reading headings                                       |
| `text-ui-lg`      | Markdown `h2`, pane and panel titles (`font-semibold`) and equivalent second-level reading headings         |
| `text-ui-base`    | Markdown `h3`-`h6`, body copy, common buttons, workspace and section titles, and other primary UI text       |
| `text-ui-caption` | Compact supporting copy that must remain one step below body text, such as the New Task feature announcement |
| `text-ui-sm`      | Secondary copy, supporting information, helper text, Tooltip copy, and Markdown inline code                  |
| `text-ui-xs`      | Tooltip keyboard shortcuts, badges, compact labels, counters, and very weak metadata                         |

- Markdown `h3`-`h6` share `text-ui-base`; distinguish their hierarchy through weight: `h3`-`h4` use `font-semibold`, `h5` uses `font-medium`, and `h6` uses `font-normal`.
- Body copy and common controls normally use `text-ui-base font-normal`; titles and labels may strengthen weight without changing their semantic size role.
- Pair secondary copy with an appropriate semantic color, usually `text-foreground-subtle`. Pair weak metadata with `text-foreground-subtlest`. Font size and color hierarchy are independent decisions.
- **Tooltip**: titles, plain descriptions, and log content use `text-ui-sm`; keyboard shortcut labels use `text-ui-xs`. Rich content such as Markdown release notes keeps its content typography hierarchy instead of flattening headings and links to the Tooltip copy size.
- **Code / Command / Path**: use `font-mono`, usually with `text-ui-base`; Markdown inline code uses `text-ui-sm`.
- When migrating a legacy explicit `13px` UI size without a deliberate compact-caption role, use `text-ui-base`. Use `text-ui-caption` only where the product explicitly requires a stable one-step-below-body caption treatment. Do not collapse either into `text-ui-xs`; `text-ui-xs` is reserved for badge-scale and very weak metadata roles.

### Markdown type scale

Markdown rendered through the shared assistant response uses a reading-oriented hierarchy while the surrounding operational UI remains compact:

- **User and assistant message containers**: `text-ui-base`
- **Body**: `text-ui-base`
- **Links**: `text-ui-base`
- **Inline code**: `font-mono text-ui-sm`
- **Code block body**: default `14px`, configurable through code preview settings
- **Code block header**: `text-ui-base`
- **Tables**: `text-ui-base`
- **h1**: `text-ui-xl`
- **h2**: `text-ui-lg`
- **h3**: `text-ui-base`
- **h4**: `text-ui-base`
- **h5**: `text-ui-base`
- **h6**: `text-ui-base`

### Typography rules

- Keep UI text readable first; use compact type only in tables, logs and code.
- Prefer `font-medium` for headings and labels; avoid heavy weights unless there is a strong reason.
- Section labels, group headings, table headers, status text and button labels are sentence case, `text-ui-sm font-medium text-foreground-subtle` (or the role's size), with no `uppercase`, no `tracking-*` and no mono. `text-ui-xs` is limited to badges, counters and keyboard hints.
- Use monospace only where the content is inherently technical.
- Use `text-ui-base` as the default app text size and for workspace titles.
- Respect i18n expansion. Do not hard-code layouts that only work for short English labels.
- Do not depend on tight truncation as the only way a component survives translation.

## Spacing

Base spacing unit is `4px`.

Recommended rhythm:

- `4px`: icon-to-label gap
- `8px`: gaps between controls in a toolbar
- `12px`: between related rows and inside list rows
- `16px`: card and panel padding
- `24px`: between sections and inside dialogs
- `32px` or more: around the draft heading and empty states

Spacing rules:

- Default to comfortable spacing. Compact spacing is for tables, logs, code and lists longer than one screen.
- Prefer a small set of repeated gaps and paddings instead of arbitrary values.
- In flex layouts with text, add `min-w-0` where truncation or shrink is required.
- In nested scroll or split-panel layouts, add `min-h-0` where scrolling must be allowed.
- Prefer `w-full + max-w-*` over hard-coded widths when possible.

## Radius

Radius follows the nesting of visible rounded containers, not component importance or layout depth. These rules are the target specification; existing component defaults may still need migration.

### Container hierarchy

- Layout regions, ordinary wrappers, groups, and separators do not count as radius levels.
- The first rounded container starts at `rounded-xl`, whether inside or outside a layout region.
- Nested rounded containers step down through `rounded-lg` → `rounded-md` → `rounded-sm`; `rounded-sm` is the minimum.
- Count the nearest actual rounded container, not intermediate DOM wrappers. Peer containers at the same level use the same radius.
- Cards, chat bubbles, tool blocks, and ordinary composite input shells follow this hierarchy; size or importance alone does not justify `rounded-2xl`.

### Approved 2xl exceptions

The following explicit exceptions may retain `rounded-2xl`; do not extend them to other components based only on size or importance:

- **Main chat input shell**: the actual `ChatPromptEditor` input shell may use `rounded-2xl`. Its drag overlay matches the shell because it covers the same surface, rather than introducing a nested container.
- **Conversation status floating panel**: the shared shell may retain `rounded-2xl` across collapsed and expanded presentations.
- **Toast**: the independent notification shell may retain `rounded-2xl`.
- **Brand icon backplates**: welcome-screen brand art and plugin-detail icons may retain `rounded-2xl` as part of their icon shape. This is not a general exception for icon buttons or content cards.

The main composer region, including its context-header layout wrapper, is layout and does not count as a radius level. Its existing decorative radius does not force the actual input shell down a level. This classification alone does not prescribe changing the layout wrapper's decorative radius.

These exceptions do not automatically grant `2xl` to nested controls or content containers. Basic controls still use the table below. Dialog shells follow their separate rules.

### Basic controls

Buttons, menu trigger buttons, ordinary Input, Textarea, and Select triggers default to `rounded-lg`. Adjust them according to the nearest rounded parent container:

| Nearest rounded parent          | Control radius |
| ------------------------------- | -------------- |
| None, or `rounded-xl` and above | `rounded-lg`   |
| `rounded-lg`                    | `rounded-md`   |
| `rounded-md` / `rounded-sm`     | `rounded-sm`   |

Control size and primary/secondary action emphasis do not independently change radius, except compact `24px` (`h-6`) controls (`size="xs"` / `size="sm"` buttons, inputs, select triggers, and segmented items), which step down uniformly to `rounded-md` (`6px`) so small-height controls keep proportional corners.

### Dialogs

- Dialog shells, including alert and confirmation dialogs, use `rounded-2xl`.
- Only chat attachment preview, feedback screenshot preview, and CUA screenshot preview dialogs keep `rounded-xl` shells.
- The dialog shell does not count toward its content hierarchy. The first rounded content container starts again at `rounded-xl`, followed by `rounded-lg` → `rounded-md` → `rounded-sm`.
- Basic controls inside dialogs follow the control table; a layout wrapper does not introduce an extra level.

### Menus and selection overlays

- Dropdown menus, context menus, Select expanded panels, and similar option/action overlays use `rounded-lg` shells. This includes the main input's `@` / `/` suggestion panel; it does not inherit the main-input exception.
- Menu items and option hover/selected backgrounds use `rounded-md`.
- Rounded containers or controls nested inside an option use `rounded-sm`.
- Each submenu is an independent overlay: its shell restarts at `rounded-lg`, and its options use `rounded-md`.
- Overlay radius does not inherit the trigger's parent hierarchy. Triggers themselves follow the basic-control table.
- Other standalone popover containers follow the ordinary container hierarchy, starting at `rounded-xl`.

### Shape exceptions and consistency

- `rounded-full` is reserved exclusively for deliberate pill shapes or circles.
- Buttons, tags, counters, and icon buttons do not qualify for `rounded-full` merely because of their component type.
- Do not introduce arbitrary radius values or use the ambiguous bare `rounded` utility.
  `packages/ui/src/components/ui/__tests__/cornerRadius.test.ts` enforces this for the tool-call blocks and the open-task
  tab strip, where small chips and rows use `rounded-md`.
- Use `rounded-none` or side-specific radius removal only where joined surfaces must form a continuous shape.
- Apply the same rules on desktop and mobile Web, across platforms and themes.

## Sizing

### Common size baselines

- **Icon sizes**: `size-3`, `size-3.5`, `size-4`, `size-5`, `size-6`
- **Control heights**: `h-6`, `h-7`, `h-8`, `h-9`
- **Square icon buttons**: `size-6`, `size-7`, `size-8`, `size-9`

### Sizing rules

- `size-4` is the default UI icon baseline.
- Two icon sizes carry the interface: `size-4` (16px) inside controls and `size-3.5` (14px) inline with text and
  status words. Compact controls never go below `size-3` (12px): Button `xs` and `icon-xs` and every Badge icon use
  `size-3`, set once at the primitive. Button `sm` uses `size-3` and `default` keeps `size-3.5` until a screenshot pass
  of dense rows approves moving it to 16px.
- Reuse existing button sizes instead of creating new height systems.
- Prefer fluid widths for content containers.
- Fixed widths are acceptable for menus, popovers, dialogs, and stable side panels.
- Avoid arbitrary `w-[...]` and `h-[...]` for ordinary business UI.

## Components

### Buttons

Preferred button system matches `packages/ui/src/components/ui/button.tsx`.

- **Primary**: `bg-primary text-primary-foreground`
- **Outline**: quiet `control-border` perimeter on `bg-card`, opaque `control-hover` fill on hover and while open
- **Secondary**: `bg-secondary text-foreground`
- **Ghost**: transparent until hover
- **Destructive**: semantic destructive fill
- **Link**: text-only with underline on hover

Preferred sizes:

- `xs`: very compact controls
- `default`: most action buttons
- `sm`: compact buttons in dense lists
- `lg`: higher-emphasis buttons
- `icon-*`: icon-only actions

Button rules:

- Use existing button variants first.
- Keep icon-only buttons square.
- Do not promote every action to primary.
- Preserve a clear action hierarchy within each panel.
- Sibling text actions share one treatment, so each reads as a button at rest. A row of labelled actions is never a
  mix of bordered buttons and bare text: next to an `outline` button, a primary or a checkbox/segmented group, the
  other labelled actions are `outline` (or `secondary` in a dialog footer), at least 24px high (`sm`). A disclosure
  toggle in such a row ("Worktrees", "Update from base") is an `outline` button with its chevron; its open state is the
  `aria-expanded` fill. `ghost` labelled buttons are for icon toolbars, menus and rows where every sibling is `ghost`;
  they still show the hover fill and the focus outline. A secondary choice on an onboarding step ("Use a cloud model",
  "Skip for now") is `outline` beside the step's primary action.
- Disabled `default`, `outline`, `destructive`, and `warning` buttons step down to a flat recessed frame (`bg-panel border-card-border text-foreground-subtlest/68` in Light; `dark:disabled:bg-panel dark:disabled:border-input-border/45 dark:disabled:text-foreground-subtlest/72` in Dark and Dim, with no shadow), keeping a readable recessed control frame and glyph legibility (`>= 3.4:1` glyph-to-fill in Light, `>= 4.2:1` in Dark/Dim) that unmistakably separates disabled actions from crisp enabled buttons (`bg-card`, `border-control-border`, `text-foreground`). Disabled `secondary` buttons step down to `bg-panel border-card-border text-foreground-subtlest/68` (`dark:disabled:border-input-border/45 dark:disabled:text-foreground-subtlest/72` in Dark/Dim).

### Inputs

- Default to `bg-input border-input-border text-foreground`
- Hover with `border-input-border-hover`
- Focus with `border-input-border-focused` and `bg-input-focused`
- Normal form fields default to `rounded-lg`, stepping down according to the nearest rounded parent in the Radius rules.
- Ordinary composite input shells follow the container hierarchy, starting at `rounded-xl`; the main chat input shell is an approved `rounded-2xl` exception.

Input rules:

- Inputs should feel calm and integrated, not glowing by default.
- Use semantic error state styling only for real validation problems.
- Do not style ordinary inputs like cards.

### Cards and Panels

- Cards use `bg-card`. Add the `border-card-border` hairline only when the card sits on a surface of nearly the same tone; never `border-input-border`, which is reserved for text fields, checkboxes, radios and switches. Radius follows the container hierarchy, starting at `rounded-xl`.
- Selectable radio cards expose an explicit indicator (`border-input-border` unchecked radio circle, `text-brand` checkmark + `border-brand bg-accent` when selected)
- Low-emphasis containers use `bg-surface`
- Neutral selected cards/segments use `bg-card-selected` across Light, Dim, and Dark; multi-select choice chips (`variant="selected"`) use `border-brand bg-accent`
- Main content cards usually use `16px` horizontal padding and compact text

Card rules:

- Cards should clearly sit above the page background but below overlays.
- Keep card surfaces quieter than overlays.
- Avoid mixing multiple card background styles in the same view unless they encode real hierarchy.

### Menus, Popovers, Dialogs

- Menus use `bg-menu` (the glass utility, see "Clean pro direction"), compact rows, `rounded-lg`, and `shadow-md`
- Menus use `border border-popover-border` and typically `p-1`
- Dropdown menus, context menus, and select popovers should share the same menu surface language
- Adjacent option rows in dropdown menus, context menus, and select popovers use a fixed `2px` vertical gap (`gap-0.5`) at the shared option-stack layer
- Popovers and dialogs use `bg-popover` and `border-popover-border`. Ordinary standalone popovers start at `rounded-xl`; dialogs use `rounded-2xl` except the three preview exceptions in the Radius rules.
- Toasts use `bg-toast`, compact padding, and stronger shadow

Overlay rules:

- Floating UI should feel precise and compact.
- Interactive overlays such as dropdown menus, context menus, selects, and popovers must render above passive tooltips when both are open. Tooltips must never cover options or controls in an active interactive overlay.
- Dropdown menu surfaces must keep their overlay shadow from the first open frame through keyboard focus and pointer hover. Global focus-reset rules must not clear the menu shadow while the content root owns focus.
- Keep menu rows scannable: one line each at the 28px control height, with no sub-cards.
- Avoid giant popovers with loose spacing unless the task genuinely needs it.
- Do not style menus like cards or reuse `bg-card` / `bg-surface` for ordinary menu content.
- Menu items should read as compact action rows, not miniature buttons.
- Prefer stable item baselines such as compact height, `rounded-md`, `px-2`, `gap-2`, and `text-ui-base`.
- Use a perceptible tonal highlight (`bg-selected` with a subtle 2px leading `bg-brand` indicator in select/listbox menus, or `bg-menu-hover` in pointer menus) so keyboard-focused options read distinctly against both resting menu rows and selection checkmarks without per-row box borders. Keep `.glass-menu` opacity high (`>= 97%`) so underlying badges never bleed through menu labels.
- Disabled items should keep their layout and hierarchy, and usually only drop to a weaker text color.
- Prefer weak separators and ordering to group actions; avoid building menus as stacked sub-cards.
- Reuse the same action-list content across dropdown and context-menu entry points when the action set is the same.
- For selected items, prefer checkmarks, radio indicators, or trailing state markers over strong full-row selection fills.
- Composite triggers with a primary action and a chevron should use a segmented shell: main action on the left, menu reveal on the right.
- Select triggers should continue to follow input-style semantics even when their expanded surface matches menu styling.
- Standard dropdown menus should usually align to the trigger's leading edge unless the trigger sits on the trailing side of a layout.
- Use end alignment when it helps menus open back toward the main content area or prevents edge crowding.
- Context menus should prioritize pointer context and appear near the interaction point rather than mimicking button anchoring.
- Select popovers should preserve a stable relationship with the trigger width and edges whenever practical.
- Keep menu offset small and consistent so the menu feels attached to its trigger while leaving enough room for border and shadow separation.
- Increase offset only when needed to avoid border collision, shadow merging, or layout crowding.

### Tabs and Selection States

- Default inactive tabs remain neutral
- Active tabs use a stronger surface contrast, not brand-fill blocks
- Flat resource/page view tabs (`Library | Browse | Downloads`, `Interface | Conversation | Code | Editor`, `Monitor | Builds | Family health`) render as a wrapping strip using tonal `bg-selected` (Light) or `bg-card-selected` (Dim/Dark), `font-semibold` active weight, and a subtle `border-border-hover` perimeter on the active tab so selection reads independently of subtle tonal steps
- Enclosed `SegmentedControl` tracks use the quiet `border-control-border` perimeter; the selected option is a raised `bg-card` segment with `font-medium`, so selection does not depend on the track edge. Increased contrast maps `control-border` back to `input-border`.

### Chat, Tooling, and Developer UI

- Chat bubbles follow the container hierarchy, starting at `rounded-xl`. Main chat input shells may retain `rounded-2xl` under the approved exception.
- Tool output, terminal-like blocks, paths, hashes, and commands should bias toward monospace
- Diff UI must use diff-specific semantic colors, not generic success/destructive colors
- Plain rows and hairlines are preferred over cards; tool output is neither cramped nor decorated.

## Elevation and Depth

Orvlet uses restrained depth. Layer through background tone and spacing first; a border is the last resort, and heavy shadows are not used.

Recommended elevation levels:

- **Base**: no shadow, structure comes from background contrast
- **Surface**: a tonal step, no border
- **Overlay**: `shadow-md` for menus, popovers, dialogs, with the glass material (blur, 10% border) from "Clean pro direction"
- **Attention**: `shadow-lg` only for toast, important floating cards, or rare emphasized panels

Depth rules:

- Do not rely on large soft shadows for ordinary layout.
- Menus and dialogs can feel elevated, but still compact and controlled.
- Background layering is usually more important than shadow strength.

## Motion

- Keep transitions fast and low-drama.
- Favor subtle fade, zoom, and directional slide for overlays.
- Motion should clarify state change, not decorate the screen.
- Avoid long, springy, or playful animations in the main workspace.

## Workspace layout

**Superseded by "Clean pro direction" (phase 2a, landed): the workspace is one continuous canvas with 1px `border` hairlines between sidebar, conversation, terminal and Side Pane; there are no frame radii, no 4px window inset and no per-frame backgrounds. The paragraph below describes the retired framed layout and its resize-handle geometry (handles keep the transparent 4px hit area and the 2px hover line, now spanning the full edge).**

Desktop and wide Web workspace content uses independent conversation, bottom terminal, and Side Pane frames. The conversation frame contains WorkspaceHeader and conversation; the optional terminal has its own frame below it, and Side Pane owns its tab bar. Frames use their own background and border, with 4px resizable gaps matching the macOS outer inset. Resize handles keep a transparent 4px hit area and show a 2px tertiary foreground (`foreground-subtlest/50`) line on hover, focus or drag. The indicator extends along the panel edge, inset by the panel radius at both ends, with rounded ends and no mask. Layout frames do not count toward content radius levels. Narrow-width Web (the optional self-hosted web UI in a phone browser) retains its single-column and drawer presentation.

## Clean pro direction (2026-11-09)

Goal: as clean and professional as T3 Code while keeping every Orvlet tool.
T3 Code is MIT-licensed; its tokens, spacing and layout ideas are adopted as patterns (facts and
ideas), never its name, logo, icon artwork or wording. Any adapted code keeps the MIT notice
(`third-party/copied-components.json`, `THIRD-PARTY-NOTICES.md`). Rollout phases and the reachability
census are in `specs/clean-pro-ui.md`; where this section and an older section disagree, this section
wins once its phase has landed.

**Default theme: Clean.** Calm neutral, near-monochrome, one accent. Light: canvas `#F6F6F7`,
sub-navigation rail (`--color-panel`) `#F1F1F3`, sidebar `#ECECEF`, raised/card/popover `#FFFFFF`, selected card `#E2E4EB` (clear stepped
tones so sidebar, sub-nav rail, canvas, and card read apart), border `rgba(24, 24, 27, 0.10)`, text-field border
`rgba(24, 24, 27, 0.50)` (`>= 3.2:1` on sidebar, canvas and cards); other controls use `--color-control-border` (foreground at 20%), foreground `#18181B`, secondary text `#52525C`,
tertiary text `#5A5A64`, primary calm indigo `#3A5FC0`, brand text `#2A4DA6`, ring `rgba(42, 77, 166, 0.94)`, diff-added `#0E602D`.
Dim: sidebar `#1A1E25`, sub-nav rail `#20242C`, canvas `#262A32`, card `#303540`, selected card `#394050`, popover `#363C49`, recessed input `#171B22`,
input border `rgba(234, 236, 239, 0.42)`, foreground `#EAECEF`, secondary `#C0C7D2`, tertiary `#B4BCC8`, menu hover `#434A5A`, primary `#6E9CFF` (`#0A0D14` ink), brand `#AACBFF`, ring `rgba(164, 200, 255, 0.94)`.
Dark: sidebar `#090A0D`, sub-nav rail `#0F1117`, canvas `#15171F`, card `#1D202A`, selected card `#2D3343`, popover `#222530`, recessed input `#0C0D11`,
border `rgba(255, 255, 255, 0.10)`, input border `rgba(244, 244, 245, 0.40)` (`>= 3.4:1` on canvas and cards), foreground `#F4F4F5`, secondary text
`#B4B4BF`, tertiary text `#A3A3B0`, menu hover `#323747`, primary `#6E9CFF` (`#0A0D14` ink), brand `#94BCFF`. All three appearances keep monotonic `sidebar < panel < canvas < card < popover` elevation, secondary and tertiary text clear `>= 4.5:1` AA on
every resting surface and `--color-selected`, and hover stays quieter than selection, never the
reverse. Odyssey stays selectable as a named theme; `specs/themes.md`
defines the migration (default selection only).

**Typography.** System sans at `--ui-font-size: 14px`; a five-step ramp (`text-ui-xl` 20px, `text-ui-lg` 16px
for pane and page titles, body 14px, helper and metadata `text-ui-sm` 13px, badges `text-ui-xs` 12px, never 11px) so titles stand out from body
text; `text-ui-xs` only for badges, counters and keyboard hints; `text-ui-2xs` unchanged (graph axes). No uppercase, no letter-spacing, no mono for labels.

**Surfaces.** One canvas with hairline dividers (phase 2a): no floating bordered workspace cards on desktop
(the window keeps its radius); separation is a calibrated tonal step (`sidebar < panel < canvas < card < popover`) plus a 1px hairline border. The selected sidebar row uses tonal `--color-selected` with no coloured bar (phase 2b).

**Controls.** Toolbars and repeated actions use ghost buttons. Outline buttons and Select triggers carry the quiet `control-border` perimeter (their label identifies them) and hover to the opaque `control-hover` fill; secondary buttons are a fill with no border. Text fields, checkboxes, radios and switches carry the `>= 3:1` `input-border`. The one approved exception (owner, 2026-12-13) is the composer card: at rest it carries `control-border`, and its `bg-card` fill, shadow, placeholder and Send button identify it; while its editor has focus it takes `input-border` and the 2px focus outline (`specs/composer-controls.md`). Default control height 28px (`h-7`), compact 24px (`h-6`, the minimum), icon buttons
`size-7`. Controls use `--control-radius: 0.5rem` (`rounded-lg`, matching the Radius table). No native
`<select>` in product chrome (phase 4b). Buttons give press feedback (`active:scale-[0.97]`) except under
reduced motion. A repeated toolbar verb is a `ToolbarIconButton` (icon, accessible name and tooltip from one
label, shortcut in the tooltip); an exclusive two-to-four way choice is a `SegmentedControl`, and a value read
back from a device or service is that control's selected state, never a sentence beside it; an empty or
loading region uses `Empty` (icon tile, title, description, action) or a skeleton (phase 4).

**Focus.** Unified 2px `--color-ring` (`94%` accent alpha, `>= 4.5:1` on every resting surface) with `outline-offset: 1px` (`outline-offset: 0px` and `z-10` on items inside enclosed `SegmentedControl` tracks and tight single-row `h-7 overflow-hidden` status bars such as `EditorStatusBar` so the full 2px focus ring never clips; `2px` on filled primary/semantic buttons); in Dim and Dark appearances, filled primary and semantic buttons (`bg-primary`, `bg-destructive`, `bg-warning`) switch their focus outline to high-luminance `--color-foreground` (`>= 12:1`) so the ring never blends into a same-hue fill; never HAL red.

**Status.** A coloured word plus a 14px icon for task and run status; a dot only for connection or
health; badges only for counts and tints at 8% (light) / 16% (dark). Always text with colour, never colour
alone.

**Materials.** In default Solid mode (`html:not([data-surface-style="glass"])`), menus, popovers, and dialogs (`.glass-menu`, `.glass-popover`, `.glass-dialog`) stay 100% opaque
`--color-menu` / `--color-popover` (`backdrop-filter: none`) with a 1px `--color-popover-border` and multi-layer elevation shadow
so underlying marks, icons, badges and hairlines never ghost behind labels or security prompts. In Glass mode
(`data-surface-style="glass"`), menus use `color-mix(--color-menu 98%, transparent)` and popovers/dialogs use
`color-mix(--color-popover 93%–96%, transparent)` with `backdrop-filter: blur(12px) saturate(1.14)` (dark
16px / 1.08) and a 1px `--color-popover-border`. All glass surfaces fall back to the opaque token when
`html[data-contrast="more"]` is set, under `prefers-reduced-transparency: reduce`, or when `backdrop-filter`
is unsupported. The composer card (phase 3b) adds a `shadow-composer` token; primary and outline buttons may
carry a 1px inner top highlight.

**Motion.** `--ease-drawer: cubic-bezier(0.32, 0.72, 0, 1)` for sliding and popping surfaces; dialogs scale
from 98% over 200ms; indicator animations are duty-cycled `steps()` loops. Every motion rule honours
`html[data-reduce-motion="reduce"]` and `prefers-reduced-motion`.

**Layout.** The header is a breadcrumb (project / task) plus ghost icon buttons with tooltips (phase 2c);
one tab strip per pane (phase 4a). A label that leaves the header stays reachable in its tooltip, its menu
and the command palette (`specs/feature-discoverability.md`, `specs/clean-pro-ui.md` census). The
sidebar footer has no wordmark; the status bar, if kept, is one muted sentence-case line; migration
banners are toasts or inline text, not boxed callouts.

### Shell and pages (phase 5, council round 1)

One shell for every destination. The window has one app sidebar, one window bar and one content column; a page
never replaces the sidebar or draws its own top bar.

- **Window bar.** One 40px (`h-10`) row with a 1px bottom hairline on every destination: the task view, every full-page
  tool (Studio, Rooms, Work chat, Schedules, Agents, Plugin Marketplace, Remote files) and Settings with Models.
  Left: the mode switch (task view) or the page title / task breadcrumb. Right: utility actions. The mode switch is a
  `SegmentedControl` look: a quiet `border-control-border` track, and the active option is a raised `bg-card` surface with
  `font-medium` and a `border-input-border` edge, never an underline or a brand fill, so the active state has one clear
  encoding in Light, Dim, and Dark that does not depend on the track edge.
- **Window bar fit.** Nothing in the window bar is ever clipped or scrolled out of view. Status pills (the council's
  power/fleet pill and terminal-fidelity badge) give way first: when the bar's content does not fit, or a task
  breadcrumb would get less than 160px, they are hidden whole, the terminal-fidelity badge before the power pill
  (`data-window-bar-collapse`, `useWindowBarFit`), and their status stays in the Council drawer. If a task breadcrumb
  still gets less than 160px, the Council drawer toggle gives way next when a visible `More > Workbench council`
  offers the same action. Otherwise the toggle stays. Closing the drawer restores focus to the visible entry point.
  The breadcrumb's title is the last thing to shrink. Only then do the
  container-width rules below move labelled actions into `More`. The bar's native drag rectangle is its content row,
  never its padded box, so the window-controls inset left of it never covers the top-left controls.
- **Header labels.** At extra-wide widths (`>= 1120px` header container) all header actions show text: `Panels` (a menu listing Files, Changes, Terminal,
  Run & Debug and Preview; the sidebar's own `Models & build` and `Agents & chat` sections keep their names, so the two never share a word),
  `Open in {editor}` (an editor glyph with its label, never a bare glyph), `Terminal`, `Work chat`, `Help`. Below `1120px`
  lower-frequency actions (`Open in {editor}`, `Work chat`, `Help`) move into the `More` menu so the workspace/task
  breadcrumb stays legible at `1280px` windows; below `980px` header container width `Layout` moves into `More` (never collapsing to a bare icon-only glyph), and below `960px` header container width `Panels` and `Terminal` also move into `More` (keeping both visible at `1280px` windows with the `264px` sidebar open). Icon-only
  buttons exist only for the side-pane toggle and the "More" ellipsis. In Code mode the side-pane strip carries no icon-only
  cluster: Split right and Split down live in the labeled "More pane actions" menu, and the area placement control
  reads "Move". A label that leaves the bar stays in a menu, a tooltip and the command palette.
- **Status line.** One quiet line at the window's bottom edge, outside the conversation column: it stays below the
  terminal drawer and side pane, never between the composer and the terminal. `text-ui-sm`, regular weight,
  `--color-foreground-subtle`, no per-item icons; Customize stays reachable as a text button. Items are separated by
  12px gaps, not vertical rules; the only line is the 1px top hairline.
- **Sidebar and sub-navigation.** The app sidebar is one tonal surface: no hairline under its top spacer, above the
  destinations block or above the footer; groups are separated by 12px of space and their sentence-case labels.
  Settings and Models keep the app sidebar. Their own navigation (General, Appearance,
  Model library ...) is a column inside the content area, selected row = tonal `--color-selected` fill, no coloured bar.
  A destination has at most one such sub-navigation column. The sections of a long page are not a second column or a
  right-hand "On this page" rail: they are indented text anchors under the active page's row in that same column (the
  current one in foreground, medium weight), or plain headings. Views of one resource (the Model library's Library,
  Browse, Downloads ...) are one flat, wrapping strip of tonal-selected tabs above the content, never a side rail.
- **Page shell.** `PageShell` gives every full-page destination one title origin, a content width (`max-w-3xl`
  reading pages, `max-w-6xl` boards and tables), 24px section rhythm and prose capped at 70 characters (`max-w-prose`
  is 65ch; use `max-w-[70ch]`). Sections are a heading plus hairline rows; do not nest a bordered card inside a card.
  Exactly one hairline separates two sections: a group or empty/loading list never closes with its own bottom line
  when the next section opens with one, and a group whose body renders nothing (for example "Library & storage"
  without the Orvlet Engine) hides with its heading. On a page that stacks several sections, each section heading is
  `text-ui-lg font-semibold`, one step above the `font-medium` sub-headings inside it (Hooks above Folder trust).
  Every full-page destination renders its content through `PageShell` (Settings, Models, Studio, Schedules, Plugin
  Marketplace; boards and master/detail views use the `full` width under the same window bar). A column header never
  repeats the window bar's title, so each destination names itself once. A provider or resource detail is a flat
  section: a heading (`text-ui-base font-medium`) then hairline rows, never a bordered box inside the page's own box.
  `SectionRows` (next to `PageShell`) is the flat form of that rule for settings forms and lists: an optional heading
  and actions, then `SectionRow` children separated by 1px hairlines, with no outer border, no card fill and no rule
  above the first row or below the last. A form inside a settings page is not wrapped in its own bordered box, a
  toggle line inside it is a row rather than a bordered card, and a list of resources is rows rather than a filled
  rounded panel with hand-drawn `h-px` dividers. Error banners keep their tinted fill without an extra border. Subagents
  is the first section converted; the others follow as they are touched.
- **Type roles on pages.** Page title `text-ui-xl`, section heading `text-ui-lg font-medium`, body and field labels
  `text-ui-base`, helper and metadata `text-ui-sm`. `text-ui-lg` is never used for body copy or labels.
- **Empty states.** A page region with nothing to show uses `Empty` with one action, sized to its content and anchored
  at the top of the region (never centered in a full-height void). A board column with no cards collapses to a compact
  header with a one-line "No tasks". An inspector column exists only while something is selected. Never a full-height
  empty pane. The `Empty` icon tile is a borderless `bg-surface` square. Nothing empty is drawn as a dashed box: a list
  slot with nothing in it (an empty task group, the unsent draft row) is a plain muted text row, and a pane with nothing
  to show (Treemapping) uses `Empty` anchored at the top.
- **Warnings.** An optional capability that is missing (for example the engine in this build) is one warning row with
  one action, drawn with the `--color-warning` token (tinted fill and border, warning icon), never
  `--color-destructive`. It is shown once per page group (the first Models page of a visit owns it). Commands render as
  inline code or move into documentation; the UI never prints Markdown backticks.
- **Settings index and pages.** The "All settings" index groups rows under sentence-case headings (the page or surface
  that holds them: General, Appearance, ... Composer, Models, Project), `text-ui-lg font-medium`, rows `text-ui-base`;
  the longer "where it lives" note is a tooltip, never a second column. Pages step type from the page title
  (`text-ui-xl`) to section headings (`text-ui-lg font-medium`) to rows (`text-ui-base`) to helper text (`text-ui-sm`).

## Responsive Behavior

The product is desktop-first, but UI must remain functional on smaller screens.

Rules:

- Start with a stable base layout, then enhance with breakpoints.
- Use breakpoints mainly for layout, width, visibility, and density changes.
- Do not change the semantic meaning of components across breakpoints.
- Prefer changing `max-width`, `grid`, `flex`, and visibility over changing component identity.
- Preserve primary actions at all breakpoints; do not hide core workflows behind desktop-only affordances.

## Accessibility and Internationalization

- Support keyboard navigation as a first-class interaction path.
- Keyboard focus is always visible. `styles.css` removes the browser's default outline and gives
  buttons, links, tabs, switches, checkboxes, radios, sliders, text inputs, spinbuttons, tree items and
  other focusable controls a unified 2px `--color-ring` outline (`1px` offset, `2px` offset on filled
  `bg-primary` buttons, `z-10` on joined controls) on `:focus-visible` (pointer focus stays unmarked).
  `--color-ring` is the accent at 94% alpha, never HAL red. Menu rows and listbox options show focus
  through highlighted-row styles. Forced-color modes use the system `CanvasText` outline. Do not add
  rules that clear `outline` or `box-shadow` on `:focus-visible`.
- Ensure contrast remains safe in light, dark, and both app theme variants.
- Write layouts that tolerate longer translations.
- Avoid icon-only meaning when a text label is practical.
- Use semantic status colors together with readable text, never by color alone.

## Implementation Guidance

- Reuse existing semantic Tailwind utilities before adding new tokens.
- Reuse component primitives in `packages/ui/src/components/ui/` before inventing one-off variants.
- Match the spacing and proportions in this document, not the densest existing screen.
- If a new UI need appears, first decide whether it belongs to structure, surface, interaction, or state. Then choose tokens accordingly.
- When in doubt, prefer quieter UI and stronger information hierarchy.

## Do

- use semantic color tokens consistently
- preserve the distinction between page background, card, and overlay surfaces
- keep controls quiet: ghost by default, one primary action per view
- use text hierarchy and space to express structure
- use monospace for technical values and command-like content
- support all shipped themes
- design for desktop, web, and cross-platform rendering constraints
- account for localization and long labels

## Don't

- use raw one-off colors in ordinary UI work
- fill large surfaces with brand color
- add arbitrary radii, shadows, widths, or heights without a stable system reason
- add a border, box or divider where spacing or a tonal step already separates the content
- use semantic error or success colors for non-semantic decoration
- create components that only look correct in one theme
- trade clarity for visual novelty in tool-heavy screens
