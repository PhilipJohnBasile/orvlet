# Clean pro UI climb

Status: adopted 2026-11-09. Goal: give Orvlet the clean, professional look and feel of
T3 Code while keeping its full set of tools. T3 Code (MIT, Copyright (c) 2026 T3 Tools Inc.) patterns and
looks may be borrowed. The design rules are in
`DESIGN.md` ("Clean pro direction"); the default theme is in `specs/themes.md` ("Clean"); the climb method
is `specs/ui-council-hill-climb.md`; reachability is `specs/feature-discoverability.md`.

## Rules

- Pattern adoption first: token values, spacing, radii and layout ideas are facts and need no notice. If any
  T3 Code source is copied or adapted, add it to `third-party/copied-components.json`, regenerate notices
  (`node scripts/licenses.mjs notices && node scripts/licenses.mjs check`) and add the one-line header
  comment. Never copy the T3 name, logo, icon artwork or wording as product identity.
- Local only: screenshots stay on this Mac, fixture data only, no telemetry, no network.
- A cleaner look may move or group controls, never hide one without a labeled entry (census below).
- Each phase is independently reviewable; never combine a token change with a markup change; behavior
  changes update the relevant spec first.
- Gates per phase: `pnpm lint`, `pnpm typecheck`, `pnpm architecture:check` and the
  targeted UI tests the phase touched. Real Electron runs use one isolated app at a time.

## Phases

| Phase | Change | Moves a label? |
| --- | --- | --- |
| 0 | Docs: `DESIGN.md` delta, `specs/themes.md`, this spec | no |
| 1a | New default `clean` light/dark token sets, theme registration, default selection migration | no |
| 1b | System sans stack, `--ui-font-size` 14px, Jost scoped to the website and brand art (the draft heading uses the system sans since the 2026-12-13 calm retune) | no |
| 1c | Control radius and heights, accent focus ring, ghost-first toolbar buttons, glass menus/popovers/dialogs, press feedback | no |
| 1d | De-uppercase sweep: every `uppercase` and `tracking-*` site in product chrome becomes sentence case | no (case only) |
| 2a | One canvas: remove panel frame radius and inset, dividers only | no |
| 2b | Sidebar: tonal selection, sentence-case section headers, status word and icon, no red bar, footer without wordmark | yes (see census) |
| 2c | Header: breadcrumb plus icon ghost buttons with tooltips; plan row into the timeline | yes (see census) |
| 3a-3c | Conversation turn chrome, composer card, optional UX borrows | yes (see census) |
| 4a-4c | Single side-pane tab strip, device/Git/Browser toolbars, empty states | yes (see census) |
| 5 | Settings flat sections, dialogs sweep, status-bar line, border audit | no |

Phases 0 and 1 change no label's words or place: 1d changes text case only (the words stay).

## Reachability census

Every entry in the table keeps a labeled path after its phase lands. "Today" is the entry in the current
build; "After" lists the entries that must exist when the phase ships. A row marked **add** names an entry
that does not exist today and must be added in that same phase (the phase is not done without it).

### Header controls that move or lose their visible label (phase 2c)

Landed in phase 2c. The title area is a breadcrumb: the project name (a ghost button that opens the same task
context popover, tooltip with the full path and branch), a `/` separator, then the task title in medium weight.
The draft header has no breadcrumb. Every header action is an icon ghost button (`size-7`) whose name is in its
tooltip, its `aria-label` and the entries named below. *Amended by phase 5 (council round 1): at wide widths the header actions show visible text; see "Phase 5 as built".*

| Control (today's label) | Before | After (tooltip + menu + palette) |
| --- | --- | --- |
| Open in (editor) | Outlined labeled split button + editor menu (`WorkspaceEditorButtonGroup.tsx`, `appHeader.openInEditor`) | Ghost editor-icon button, tooltip "Open in {editor}", same editor menu on the chevron; palette "Open in editor" (`open-in-editor`, added, desktop with a task open; it asks the mounted header button to act, and tells the user when no editor was found) |
| Help | Labeled button at wide widths, icon at narrow; menu with Product docs, Report an issue and desktop entries (`WorkspaceHelpMenuButton.tsx`) | Icon ghost button, tooltip "Help", same menu; palette "Product docs" (exists: `product-docs`); the Settings page keeps its labeled Help button (`showLabel`) |
| Terminal | Labeled toggle at wide widths; leader key `t` | Icon ghost toggle (`aria-pressed`), tooltip "Toggle terminal" with its shortcut; palette "Toggle terminal" (exists: `toggle-terminal`); Tools card in the side pane landing |
| Side pane | Labeled toggle at wide widths | Icon ghost toggle, tooltip "Expand side pane" / "Collapse side pane" with its shortcut; palette "Toggle side pane" (`toggle-side-pane`, added); palette "Move side pane to the other side" (exists: `switch-side-pane-dock`) |
| Work chat | Labeled toggle at wide widths with unread dot | Icon ghost toggle, tooltip "Work chat" plus the unread dot; palette "Open Work Chat" (exists: `open-work-chat`); sidebar Tools row "Work chat" |
| Layout (workbench toolbar) | Labeled menu button at wide widths | Icon ghost menu button, tooltip "Chat layout", same menu |
| Plan row ("Plan: Add a plan item") | Caps row between header and messages (`v4/UserPlanItems.tsx`) | One collapsible "Plan" card at the top of the conversation (`v4/ConversationPlanCard.tsx`, passed as the timeline `headerSlot`, so it scrolls with the messages): header "Plan" with an item count, collapsed while the plan is empty; the plan stepper and "Add a plan item" action inside, unchanged; a read-only task with no plan shows no card |

### Sidebar (phase 2b)

| Item | Today | After |
| --- | --- | --- |
| Section labels (Projects, No project, Tools) | Mono caps (`WorkspacePurposeSection.tsx`, `WorkspaceSidebar.tsx`) | Same words in sentence case (Phase 1d changes the case; 2b changes the style) |
| Tools block (Studio, Models, Compare models, Rooms, Work chat, Schedules, Agents, Plugin Marketplace) | Icon plus full name, one click | Unchanged: normal sidebar rows, full names stay visible |
| Footer wordmark "Orvlet" | Caps wordmark with red dot | Removed; the product mark alone opens the app menu (accessible name "Orvlet menu"); the product name stays in the window title and Settings > About |
| Active row red bar | 2px HAL red bar | Removed; tonal selected surface (`--color-selected`, 13-14% ink) louder than hover (`--color-hover`, 8%); `aria-current` unchanged |
| "Settings have moved" card | Boxed callout | Unboxed inline text with the same one-click details and dismiss |
| Task status ("Awaiting approval" badge, spinner, error dot) | Green badge, leading spinner, leading red dot | Coloured word plus 14px icon: Working (sky), Awaiting approval (amber), Failed (red); Working and Awaiting approval show live elapsed time since this window first saw the state; the unread dot stays |
| Settled and snoozed shelf | Caps-less small text, count in label, no row action to open | A collapsed "Settled" section with a count (tooltip "Settled and snoozed"); rows open their task; tasks marked completed rest here with Reopen (`specs/settle-snooze.md`) |
| Tools rows | `h-6` 12px | `h-7` 14px rows with 16px icons and the same full names; task and project rows are `h-8` |

### Composer and conversation (phase 3)

| Item | Today | After |
| --- | --- | --- |
| PERMISSION row | Caps label row | A "Permissions" chip inside the composer toolbar, same options |
| Ask other AIs | External chip | Chip inside the composer toolbar, same label |
| Status bar | Caps one-line bar | Muted sentence-case line, same items |
| Turn metadata (model, time) | Always visible caption | On hover and in the message's copy menu |

### Side pane and device tools (phase 4)

| Item | Today | After |
| --- | --- | --- |
| Pane tool landing | Tools cards (Files, Find in files, Changes, Terminal, Run and Debug, Preview, others) | Same cards as the "Open a surface" empty state; unchanged labels |
| Simulator bar (Home, Lock, Volume up, Volume down, Rotate left, Rotate right, others) | Eight outline text buttons | Ghost icon buttons with tooltips naming the same verbs; the full list stays in an overflow menu with labels |
| Split right / Split down / Code | Second tab row | One icon cluster at the tab strip end with tooltips and an overflow menu with labels |

### Destinations that must not regress (all phases)

Tasks, Studio, Models, Compare models and the council, Rooms, Work chat, Schedules (Automations), Agent
Manager, Plugin Marketplace, Settings and every settings page plus "All settings", Command palette. Each stays
one visible labeled click from the sidebar or the palette; the tour fixture
(`tests/fixtures/ui-council-tour.mjs`) is the evidence.

### Phase 1d case-only sites

The 1d sweep touches these chrome sites and keeps their wording: header buttons (Open in, Help, Terminal,
Side pane, Work chat, Layout), sidebar section labels and footer, composer Plan/Permission labels and
suggested-chip kicker, composer option group titles, model config group titles, status-bar items,
run-debug headings (Tasks, Pipelines, Shadow checks, Debug), tool call block headings, mention panel
headings, remote environment and connection wizard headings, onboarding, skills and model library
headings, trajectory pane headings. Graph axis furniture (`text-ui-2xs`) is the only type
exception (the draft greeting stopped being one in the 2026-12-13 calm retune), together with pairing and verification codes (`tracking-widest` on a monospace code),
generated design-output HTML (`design-canvas/designOutputs.ts`, a user artifact) and the pixel-art bitmap font.
Data-driven labels (trajectory roles, task sources, vim mode) use `capitalize` instead of `uppercase`. Every
other `tracking-*` utility, including the negative tracking on titles, is removed so chrome has no
letter-spacing; labels that were `text-ui-xs` mono become `text-ui-sm font-medium` (13px since the calm retune; 12px is the floor).

## Phase 4 as built (side panes and device tools)

- **4a Side pane.** The activity bar row becomes the pane title row: the active surface's title on the
  left (`side-pane-title`, `text-ui-base font-medium`) and the Changes / Files / Browser / Canvases switch as
  tonal ghost pills on the right (same testids, shortcuts and `aria-pressed`). The tab strip below it is the
  one tab strip: 40px high, the tab list, the add-tab menu, then one icon cluster. In the cluster Split right
  and Split down are icon-only ghost buttons (testids `side-pane-split-right` and `side-pane-split-down`
  kept) with tooltips, the area grip loses its "Code" text (name and tooltip stay), and a "More pane actions"
  overflow menu (`side-pane-more-actions`) lists Open a surface, Split right and Split down with labels. Per-group
  bars use the same icon buttons with tooltips. The Tools landing is renamed "Open a surface": the same cards
  and labels, drawn as quiet ghost rows instead of bordered boxes; the empty split group uses the same list.
- **4a follow-up (council r1 close-out).** The two split icons left the
  tab strip at every width (merged with ui-clean-6's round 2 rule: no icon-only clusters in the strip); Split right and
  Split down live only in the labeled "More pane actions" menu, so the active tab keeps a readable label. Every pane action
  is also a command palette entry while a side pane is shown: "Side pane: Open a surface", "Side pane: Split right" and
  "Side pane: Split down" (`lib/sidePaneCommandBridge.ts`; the visible pane registers itself as the target, the same
  pattern as the device entries). Real-app fixtures that used to click `side-pane-split-*` directly go through
  `tests/fixtures/side-pane-split.mjs`, which opens the overflow menu (it still clicks an icon if one is ever shown).
- **4a council round 2 (item 11).** The side pane header is one row of 40px: the surface switcher, the tab strip and
  the icon cluster. The pane-title row and its four pills are gone; the switcher replaces them: a labeled button that
  names the active group with its open-tab count ("Changes 1") and opens a menu of Changes, Files, Browser and
  Canvases with counts and their shortcut hints. A group with no open tab stays listed and readable ("none open")
  and cannot be chosen; the shortcuts (⌘⌥1..4 on macOS, Ctrl+Alt+1..4 elsewhere) are unchanged. Test ids keep their names
  (`session-activity-bar` is the switcher, `session-activity-trigger` its button, `session-activity-<group>` the menu
  items, `data-active` instead of `aria-pressed`). Inactive tab labels use the foreground at 80% (no faint gray).
  A tab's title tooltip appears on pointer hover only and closes on press, so a focused tab never leaves a floating
  tooltip over the content. The device toolbar is an even grid, never a ragged wrap: Home, Lock, Screenshot and Record are
  equal-width labeled buttons (two columns in a narrow pane, four in a wide one), and "More" is the overflow icon at the
  end of the display-settings row (accessible name and tooltip "More"). Below a 340px pane the tab overview button and
  the area-move grip leave the strip; "Search tabs" (the tab overview with its search field) is the first entry of "More pane actions" at every width and the palette entry "Side pane: Search tabs", and the dock stays reachable from the palette's "Switch side pane dock", so the
  switcher, one readable tab, "+", "More pane actions" and the collapse button fit on one row.
- **4b Device pane and toolbars.** `ToolbarIconButton` (icon, accessible name and tooltip from one `label`,
  optional shortcut) is the recipe for repeated icon verbs. Council round 1 (item 12) found rows of small
  unlabeled icons and a clipped status in the device selector, so the simulator control bar is labeled: the
  device `Select` shows the device name and OS in the trigger and the state ("Booted") as its own non-truncating
  status beside it (the menu lists the full "name · OS · state" lines); the toolbar row is labeled text buttons
  Home, Lock, Screenshot and Record (Stop recording while recording) plus a "More" menu with icon and label for
  Volume up, Volume down, Rotate left, Rotate right, Choose folder and Detach; frame rate and resolution are
  shared `Select`s on their own row. Every action keeps its test id, a shortcut hint where it has one, and its
  command palette entry. The tools drawer shows Appearance as a segmented Light/Dark control, Text size and
  App/permission service as `Select`s, and Allow/Deny/Reset as a segmented control; the device's read-back value
  is the control's selected state (no "Read from the device: ..." sentences); Location shows the reported point
  in its fields and has a labeled "Read from device" button. Git and Browser pane toolbars follow the same
  recipe. The device actions are command palette entries (Device: Press Home, Lock, Volume up, Volume down,
  Rotate left, Rotate right, Take screenshot, Start or stop recording) enabled while a Device screen pane shows a
  simulator.
- **4c Empty states.** `Empty` (icon tile, title, description, optional action) is the one empty-state recipe;
  skeleton rows follow `specs/loading-skeleton.md`. Applied to the side-pane landing sections, the Git and
  Device pane empty states and the draft empty state.
- **4d Evidence.** `tests/fixtures/ui-council-tour.mjs` opens the side pane tabs (Changes, Files, Browser,
  Canvases), the Open a surface list and the overflow menu. The device pane and its Tools drawer are captured
  by the render fixture `tests/fixtures/ui-climb-device-pane.mjs`, which mounts the real components against
  a fake platform (no simulator is booted).

## Phase 3 as built (conversation and composer)

- **3a Turn chrome.** The assistant answer stays plain prose. The rows under it share one quiet recipe
  (`components/ui/quiet-row.ts`: `text-ui-sm`, muted, icon, label, detail, chevron at the end, no boxed
  badges): "Worked for ..." (the work history trigger, no rule under it, clock icon), "Coding taste"
  (`ReplyTasteAttribution`, a `details` row), "Summary" (`TurnBrief`) and "Activity & checks"
  (`TaskWalkthroughCard`; "No check recorded" and the check chips become muted or destructive text, not
  badges). They keep their testids and their state; they are grouped by being stacked tightly in one
  column rather than hidden behind a second disclosure, so each stays one click away. Model attribution
  (`TurnAiLabel`) and the completion time ("Answer completed", "Ended") form one muted meta line
  (`turn-meta-line`) that shows on hover or keyboard focus of the turn (always on touch); the handoff notice
  stays visible. The user's own timestamp shows on hover of that message. The user message is a soft tonal
  surface (foreground at 6%, `rounded-2xl`, no border).

- **3b Composer.** One card: `rounded-2xl`, 1px foreground 8% outline, `0 1px 2px` soft shadow, no rule between
  the editor and the toolbar row. The toolbar row carries, in order: attach (+), the Permission chip (test id
  `composer-context-strip` kept, tooltip and accessible name "Permission" with the current mode and shortcut),
  the "Ask other AIs..." ghost chip (`conversation-bridge-open`; in a selection side chat "Bring back to
  thread", `side-chat-bring-back`), then at the end model, thinking, Options (already borderless ghost
  controls), voice, dictation and the round Send / Stop button. Nothing floats above or below the card
  any more: the "Ask other AIs" bar, the bring-back bar and the Permission strip are gone. Every control keeps its
  label in a tooltip or visible text and its command palette entry. The "Composer context" Appearance
  switch is retired (its preference is kept and ignored; see `specs/composer-controls.md`).

## Council round 1 fixes (component and token level)

- **Permission label (finding 3).** The Permission chip keeps its label and chevron ("Ask before changes") in every
  composer state from `@lg/composer` (32rem) upward so split-pane chat keeps the full permission label visible. The
  secondary "Ask other AIs..." chip yields its label first (icon with tooltip below `@2xl/composer`).
- **Turn rows (finding 11).** The quiet rows are `w-fit` and left-aligned at the text measure, with the chevron right after
  the label and the detail text after it. The Plan row follows the same recipe; an empty plan shows only a quiet "Add a plan
  item" row (the action stays reachable, there is no full-width "Plan / No items yet" band) and opens into the stepper.

- **One selected state (finding 2).** The 2px brand left bar is removed from every nav-item component that still drew it
  (Settings page nav, Studio views, grouped task rows, Work chat channels). Selection is the tonal `--color-selected`
  fill only. A selected option in a choice group (Compare mode, import source, Studio method, bridge kind, phone platform)
  uses the new `selected` Button variant, a tonal surface lift with the hairline border, not a brand fill.

- **Switches (finding 6).** Off is a neutral white raised thumb (hairline shadow) on the soft `secondary` track with a
  hairline ring; on is the accent (`--color-brand`) track with the same thumb; disabled is the same control at half strength.

- **One control language (finding 8).** Action buttons are one shape (`rounded-lg`): the pill overrides on Plugin store
  install/update, the queue-send dialog, the room Send button and the plan "go" button are removed (chips and icon-only
  controls keep their own shapes). Native `<select>` elements share one look through a single unlayered rule in
  `styles.css` (rounded-lg, hairline `input-border`, 28px minimum height, chevron, accent focus ring); the shared Radix
  `Select` stays the component for new work and the two look the same. The light primary and brand are calmed from
  `#1B4ED8` to `#3A5FC0` (5.9:1 on white); dark is unchanged.

- **Contrast (finding 14).** The `dark:` variant now follows the app theme class (`.dark`, set by `useTheme`/`bootTheme`),
  not the OS color scheme. This was the cause of the agent avatar initials at about 2.2:1: a light app theme on a dark Mac
  applied the dark fills with near-white initials. The legacy base-theme tertiary and placeholder tokens
  (`--color-foreground-subtle`, `--color-foreground-subtlest`) are raised (light 82%/74%, dark 76%/62% of the ink); the
  clean palette already holds 4.8:1 or better on every resting surface. `packages/ui/test/avatarContrast.test.ts` adds the
  avatar palette (light and dark) to the 4.5:1 checks and pins the class-based `dark:` variant.
- **Bugs.** The accent picker's "Default" swatch shows the effective accent (`--color-primary`) instead of ink, and the
  trigger carries the same swatch. Text inputs show their focus border, fill and ring on `:focus` (not only
  `:focus-visible`), so the Studio Name field is visibly focused however it received focus.

- **Rooms avatars (finding 14, found in the round 1 capture).** The Rooms view draws its avatars from `ROOM_COLORS` (saturated
  fills) with white initials (2.1-3.9:1), not from the subagent classes. Each avatar now picks white or near-black ink by
  contrast (`roomColorInk`), and two fills are adjusted (`#885CF5` to `#9468F7`, `#EA4045` to `#EE4F54`) so every fill reaches
  4.5:1; `avatarContrast.test.ts` pins it.

## Phase 5 as built (shell and pages, council round 1)

Council round 1 (`ui-climb-20261109/council-r1/convergence.md`) found five layouts sharing one palette. Phase 5 puts every
destination on one shell. Rules are in `DESIGN.md` ("Shell and pages").

| Item | Change | Labels moved |
| --- | --- | --- |
| Window bar | `WindowBar` (`app-shell/WindowBar.tsx`), 40px hairline row, used by the task view, every full-page tool and Settings/Models | no |
| One sidebar | Settings and Models render beside the app sidebar; their navigation is a column in the content area (`SettingsPage`) | the "Back to workspace" row becomes the window bar's back button and the sidebar's active destination |
| Task header | Chat/Code switch, breadcrumb and utility actions in one row; the second toolbar row is gone except in Code-only mode | no |
| Tools entry | A labeled `Panels` menu in the header (renamed from `Tools` in round 2; the sidebar keeps `Tools`) lists Files, Changes, Terminal, Run & Debug and Preview (the side pane landing keeps its cards) | yes: Terminal and Work chat show text at wide widths; below 880px they move to a labeled `More` menu |
| Settings index | Opens at the top with its title and search; rows grouped under sentence-case headings | no |
| Agents | Five columns fit the width or scroll with a visible edge fade; empty columns collapse to a header and one line | no |
| Page type and copy | Page type roles enforced, prose capped at 70 characters, compact empty states, no raw backticks, one warning row for the optional engine, "Backups" shows a real value or is hidden | no |

Reachability: every moved entry keeps a labeled path (the `Panels` and `More` menus, the sidebar Tools block, the command
palette). The tour fixture (`tests/fixtures/ui-council-tour.mjs`) is the evidence; captures live in
`ui-climb-20261109/r1-shell/{light,dark}/`.

## Council round 2 fixes (component and token level, ui-clean-3)

- **Raised card (finding 1).** The surface ladder is now visible: light canvas `#F6F6F7`, sidebar `#ECECEF` (a step darker than the canvas),
  card `#FFFFFF`; dark canvas `#0A0A0B`, sidebar `#111113`, card, popover, input and menu `#17171A`. Every bordered, rounded container that
  was filled with the translucent `bg-surface` tint (153 sites in 116 components) now uses `bg-card`, so cards sit above the page with their hairline.

- **One selection encoding (finding 2).** Selection is the tonal `--color-selected` fill and nothing else: the vertical tab bar and the
  horizontal tab underline in `Tabs`, the Model library rail (blue left bar and bottom bar) and the "On this page" rail (black left bar) are
  removed, and those rows use the selected fill. The token pair is `--color-hover` (8%) under `--color-selected` (13-14%) in every built-in theme
  (Odyssey light selected raised from 10% to 14%; `colorThemes.test.ts` pins selected stronger than hover). A selected Tools row keeps its fill
  on hover, and no sidebar destination reads as current while a Settings page is open (the Settings navigator has its own single current row).

- **One button and radius language (finding 4).** Buttons are primary (accent fill), secondary (one hairline-bordered raised button: `outline`
  and `secondary` now render identically, so the gray-filled third style is gone) and ghost; a selected option in a choice group uses the
  `selected` variant. Buttons, search fields and segmented tabs use `rounded-lg` (segments `rounded-md`); the pill (`rounded-full`) remains
  only for badges, count chips, avatars, switches, progress and floating indicators. The command palette and attention-switcher search
  fields, the Settings and Usage segmented tabs (one look: `bg-surface-hover` track, selected segment lifted to `bg-background`), the
  Automations and Plugin store filters, the Resource manager tabs, the Room send button and the suggestion chips lost their pill radius.

- **Composer and turn meta (finding 5).** The "Ask other AIs..." chip leaves the toolbar-fit collapse order: labeled at a composer container width of
  36rem or more, icon with a tooltip below it (a deterministic breakpoint instead of a measured one that dropped the label at wide widths).
  The turn action row (Copy, Read aloud, Pin, Regenerate, Like, Dislike, Edit, Fork) shows each action's name beside its glyph at a conversation
  container width of 56rem or more; below that it is icon-only with the name in the tooltip and the accessible name.

- **Type floor and tertiary contrast (finding 6).** `--text-ui-xs` and `--text-ui-2xs` are `max(12px, base - 2px)` and, since the 2026-12-13 calm retune,
  `--text-ui-sm` is `max(12px, base - 1px)` (13px at the default): no interface text is below 12px (the 6 arbitrary `text-[9|10|11px]` sizes in product code became `text-ui-sm`). Tertiary text is `#60606A` in light
  (5.3:1 on the sidebar, 5.8:1 on the canvas) and `#8D8D97` in dark (5.4:1 on the card, 5.7:1 on the sidebar); the legacy base themes were raised in round 1.

- **States (finding 9).** The shared `Switch` and the automation switch share one recipe: off is a `foreground/50` track (3.4:1 against white,
  well above 3:1 on the dark card) with a white raised thumb, on is `--color-primary` (the same accent as primary buttons, so one accent per theme in
  both themes), and disabled is the same control at 40% opacity. The global focus ring (2px `--color-ring`, 1px offset, `:focus-visible`) covers
  buttons, links, switches, tabs, sidebar rows and quiet rows; `tests/fixtures/ui-round2-focus-contrast.mjs` records the focused element and its
  computed outline for 44 Tab stops and captures the keyboard-focus and `data-contrast="more"` passes.

- **Reading measure and rhythm (finding 10).** The default "Readable" prose width is `56ch`, about 72 characters of proportional text
  (the earlier `72ch` rendered 89-95 characters per line because `ch` is the width of "0"); the setting's label stays "Readable (about 72 characters)"
  and now matches what is drawn. Turn rhythm is tighter: the gap between a turn's rows is 12px (was 20px), a turn starts 24px below the previous
  one (was 40px), and the quiet disclosure rows are 24px high.

- **Focus ring strength.** The round 2 keyboard-focus pass (`r2-components/focus-*`) showed 43 of 44 Tab stops with a 2px ring, but at 55% accent the ring
  read at about 2.4:1 on the sidebar. The clean `ring` token is now 90% accent in both themes (the stylesheet fallback too); the one stop without a ring
  is a scroll container (`div`) that receives focus in the tab order.
- **Narrow task header (row 1578, 820px with the sidebar open).** The header's Panels button hides below a 700px header width and its entries
  (Files, Changes, Run & Debug, Preview; Terminal was already there) are always listed in the labeled More menu, so nothing clips before the
  header collapses. More's items live in a portal and cannot follow the bar's container query, hence the always-listed entries.
- **Appearance writes (row 3150).** Every Appearance control writes the whole `appearancePreferences` object from its last render's `preferences`,
  which only updates after the previous save and a settings refresh; quick successive changes (prompt font, terminal font, smoothing) each started
  from a stale base and the later save erased the earlier one. `settings/appearanceWrites.ts` merges each patch onto the newest in-flight value and
  saves in order; Appearance, Chat layout, Display detail, Color theme, Places map and Thread details controls all write through it
  (`test/appearanceWrites.row3150.test.ts`). q-ui-a's narrower fix of the same race (`appearanceBase`, commit 4983cf99c) is kept in `lib/appearancePreferences.ts`; the Appearance controls use the write queue, which also orders the saves.

- **Remote connect dialog (council round 2).** In the Connecting step the log card has a minimum height (10rem) and the column scrolls, the error alert
  is bounded (`max-h-44`, scrolling, wrapping long unbroken text) and the Back and Retry buttons stay below both, so a long error (for example the SSH
  server's stack trace) no longer overlaps the "Connection log" heading or the buttons.

## Phase 5 round 2 (council round 2)

Council round 2 (`ui-climb-20261109/council-r2/convergence.md`) found four columns on Model library, five title origins and
nested cards in Models settings. Rules are in `DESIGN.md` ("Shell and pages").

| Item | Change | Labels moved |
| --- | --- | --- |
| 3 One shell | Settings pages render through `PageShell`; the per-page "On this page" rail and its narrow-width select are gone, and the page's sections are anchors under its row in the Settings navigation column (`SettingsPageAnchors`, test id `settings-page-index` kept). The Model library's views are one flat wrapping tab strip (test ids `model-library-tab-*` kept, the "Tools" divider label becomes a hairline). Models settings drops its outer card and every bordered box inside a provider (endpoint discovery, pool, canary, authentication, privacy, accounts, key pool); they are heading plus hairline sections. Studio's main column uses `PageShell`; the Rooms list column no longer repeats the title. | no |
| 5 Header and Code mode | `Open in {editor}` shows an editor glyph plus its label (`Open` below a 1100px header); the narrow More menu lists Open in editor, Terminal, Work chat and a Help sub-menu (`workspace-header-more-help`); Help shows at 880px and wider, More below it, so no width has neither. Code mode's side-pane strip drops the icon-only Split right / Split down buttons (the labeled "More pane actions" menu and the palette keep them) and the area placement chevron reads "Move" | `Open in` and Help gain a menu path below 880px |
| Panels | The header pane menu is `Panels`; the sidebar's `Tools` section is unchanged. The palette's Terminal, Preview and Side pane entries gain the keywords "panels" and "panel" | renamed |
| 7 Status line | `WorkspaceStatusBar` renders once at the bottom of the content column, below the conversation, side pane and terminal drawer; regular-weight `text-ui-sm` `foreground-subtle`, no item icons | no |
| 8 Empty states | Compare models: content-sized (no 32rem void), the left buttons are outline and ghost (the form's Start comparison is the one primary), one muted line for no comparisons, the form heading no longer repeats "New comparison". Agents: a compact top-anchored `Empty` with a "Back to tasks" action, and the inspector column only while a run is selected. Rooms: the empty state is top-anchored and the list keeps one short line | no |
| 12 Settings index | Rows group under sentence-case headings by home (`groupSettingsIndexRows`), the note is a tooltip, section headings are `text-ui-lg font-medium` | no |
| Engine warning | `OptionalEngineNotice` uses the warning token (tinted fill and border), one action, and `claimEngineNotice` shows it once per visit to the Models group (`releaseEngineNotice` runs when Settings leaves the group) | no |

- **Settings/Models horizontal containment and collapsed-sidebar overlay stacking.** The Settings/Models host chain (`[data-settings-host]`, `WorkspaceSettingsLayer`, `SettingsPage`, `PageShell`, `Tabs`, `TabsContent`) carries `min-w-0` (with `overflow-hidden` on the host and page root), `SelectTrigger` carries `min-w-0 max-w-full`, and `SettingsRow` trailing controls use fluid `min-w-[min(...,100%)]` floors so no child clips past the right edge across `900px–1600px` windows whether the app sidebar is open or collapsed. `DesktopTopOverlay` uses `z-30` (above `[data-settings-host]` at `z-20`, below dialogs/popovers/toasts) so the sidebar-toggle and navigation buttons stay visible and clickable when the app sidebar is hidden. Multi-column Settings/Models cards (Model library Browse split pane, filter panels, Roofline simulator, Concurrency profiler) respond to container width (`@container`) rather than viewport width because the app sidebar and Settings navigation consume up to `488px` of window width.

## Verification

- Phase 0: documents only; the specs are checked by review.
- Phases 1a-1d: `packages/ui/test/colorThemes.test.ts`, `themeLegibility.row2115.test.ts`,
  `themeSlots.row2121.test.ts`, `seasonalThemes.test.ts`, `personalPreferences.test.ts`, the UI tests that
  render touched components, and `tests/fixtures/ui-council-tour.mjs` screenshots (light and dark).

## Calm retune (2026-12-13)

Owner-approved direction: calm, spacious, chat-first. This section records the token, type and first-screen part
(DESIGN.md is the authority for the rules).

- **Clean tokens.** Hairlines are quieter: `border` 0.10 (Light, Dark) and 0.11 (Dim) ink alpha; `card-border` 0.10 to 0.12;
  `popover-border` 0.12 to 0.14 (the elevation shadow does the work). The Dim `card-border` outlier (0.46, a near-control edge on
  every card) is gone. Text-field borders keep WCAG 1.4.11: `input-border` is `rgba(24, 24, 27, 0.50)` in Light (`>= 3.2:1` on
  sidebar, canvas and card), `rgba(244, 244, 245, 0.40)` in Dark and `rgba(234, 236, 239, 0.42)` in Dim (`>= 3.0:1`). Secondary and
  tertiary text step down but stay `>= 4.5:1` on every resting surface and `--color-selected`: Light `#52525C` / `#5A5A64`, Dark
  `#B4B4BF` / `#A3A3B0`, Dim `#C0C7D2` / `#B4BCC8`. Dark and Dim menu hover darken (`#323747`, `#434A5A`) so tertiary text keeps AA on
  it. Light `selected` is 0.12 ink. The `packages/shared` Clean palettes and the `.theme-orvlet-*` first-paint blocks carry the
  same values (`packages/ui/test/calmRetuneTokens.test.ts`).
- **Control border.** `--color-control-border` (foreground at 20%) and `--color-control-border-hover` (32%) are derived in
  `@theme`, so every theme gets them. Controls whose label or glyph identifies them (outline buttons, Select triggers, segmented
  tracks, chips, the native `select`) use it; text fields, textareas, checkboxes, radios and switch tracks keep the 3:1
  `input-border`. Increased contrast and the High contrast theme map `control-border` back to `input-border`.
- **Type ramp.** Five steps at the 14px default: `text-ui-xl` 20px, `text-ui-lg` 16px (was 17), `text-ui-base` 14px,
  `text-ui-sm` 13px (was 12), `text-ui-xs` 12px. `text-ui-caption` (13px) is a deprecated alias of the sm role. Each token has a
  unitless `--text-ui-*--line-height` companion (28 / 24 / 20 / 18 / 16px at the default).
- **First screen.** The draft heading is one sentence-case `<h1>` in `text-ui-xl font-semibold` ("What are we working on?";
  office mode "What should we get done today?"), with no app icon, kicker line, Jost display type, font fitting or
  time-of-day greeting. Clean draws no workspace backdrop (`--theme-stage-backdrop: none`, also the CSS fallback), so the
  default first screen is a flat canvas; other named themes keep their SVG.
