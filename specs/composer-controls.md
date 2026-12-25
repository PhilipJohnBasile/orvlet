# Composer toolbar controls: names and meters

The chat composer toolbar collapses labels to icons at narrow composer widths. Every control keeps
an accessible name that carries its current value, whether or not the text is visible.

- **Thinking**: the reasoning control's trigger text is "Thinking: {level}" (for example
  "Thinking: On", "Thinking: Off", "Thinking: High"); the same text is its accessible name and,
  when the label is hidden, its tooltip. Menu items keep the bare level names.
- **Thinking (fixed models)**: a selected model that declares exactly one reasoning level (for
  example Apple on-device `disabled`, or `default`), or no reasoning level at all, still shows the
  control as a non-interactive fixed state (`data-thought-level-fixed="true"`): the brain icon plus
  "Thinking: {level}", or "Thinking: Model default" when no level is declared. Its accessible name
  and tooltip say "Thinking: {level}. This model does not offer adjustable reasoning levels." The
  fixed state never opens a menu, never invokes the selection handler and never writes a reasoning
  choice; it exists so the thinking setting is always findable next to the model picker. Adjustable
  levels come only from the model's declared `optionSpecs.reasoningLevel.values` — the UI never
  invents levels a model did not declare.
- **Permission mode**: the mode trigger's accessible name is "Permission mode: {mode}" (for example
  "Permission mode: Ask before changes"), including when only the icon is shown.
- **Context usage**: the meter trigger's accessible name is "Context used: {percent} ({used} of
  {total} tokens)" (`formatContextUsageAccessibleLabel`). The icon is a static meter: a complete
  faint track circle and a filled arc starting at 12 o'clock, growing clockwise, with no rotation
  animation. Any nonzero share draws at least a 4% arc.
- **Defaults are icons**: a control whose value is the default shows only its icon, in the subtle
  foreground color, because its name carries no information: the built-in agent ("Agent: Orvlet"),
  the default agent profile ("Profile: Default"), the project's permission settings ("Permissions:
  Project settings") and the provider's own processing tier ("Provider setting"). Choosing another
  value shows its name. The accessible name and tooltip always carry the full value; the processing
  tier keeps its value text in the DOM (visually hidden) so the menu stays in sync.
- **Collapse order**: when the toolbar does not fit, labels collapse to icons one control at
  a time in ascending `data-composer-collapse-priority` (`COMPOSER_COLLAPSE_PRIORITY`): a chosen
  processing tier (-6), agent profile (-5) and permission profile (-4) first, then the sandbox
  status chip (-3), a chosen external agent (-2), Computer Use (1) and the plan marker (2). The host
  chip ("Ask other AIs..." and, in a side chat, "Bring back to thread") yields its label before the
  permission mode: it stays icon-only with its full tooltip and accessible name below the `@2xl/composer`
  width so the permission mode retains its text label and chevron starting at `@lg/composer` (including
  split-pane chat widths). Secondary labels therefore never keep their text while the permission mode or
  the model loses its own, and a status chip never costs the permission-mode label its text while
  collapsing the chip is enough. Every collapsible control hides its label when marked
  `data-composer-compact="true"`; its accessible name and tooltip still carry the full text. When
  the toolbar stacks into two rows (narrow composers, e.g. 320px), the model selector's label
  truncates with an ellipsis so Thinking, Options, Dictate and Send keep their own space on the
  model row; no control ever overlaps another. The
  `Ask | Plan | Build` segmented pill uses a recessed track (`bg-background dark:bg-sidebar`) and a
  clearly bordered active segment (`bg-card border-border-hover` in Light, `bg-card-selected border-input-border`
  in Dim/Dark) so active intent stays unmistakably legible across all three appearances.
- **Empty-state suggestions**: the project prompt suggestions share one row; each chip truncates
  its text (the full prompt is its tooltip) rather than stacking into full-width rows.
- **No model configured**: the error banner's action is a primary button "Add a model provider" that
  opens Settings → Model settings, as before.

- **Model picker extras, send key, attachments**: the picker's **Recent** group and the mid-task
  model switch confirmation, the **Send messages with** preference, failed-attachment **Retry** /
  **Send without files**, and **Annotate** / **Draw a sketch** are specified in
  `specs/conversation-actions.md`.

Verification: `packages/ui/test/composerAndChooserPresentation.test.ts`,
`packages/ui/test/thoughtLevelPresentation.test.ts` (fixed-model presentation).

## Permission mode ownership per tab

Every conversation surface owns its permission mode (Ask before changes, Edit automatically,
Full access, Turbo) and its Plan marker. The runtime keeps both in the session's own config, so
switching back to a tab restores that tab's choice. Changing the mode in one tab never changes
what another tab shows or applies.

The mode a brand-new task opens in is remembered per workspace from how tasks were **started**:
only a task's first prompt records the remembered starting mode. Sending a follow-up inside an
existing task never rewrites it, so switching one long-running tab to Edit automatically (or any
other mode) does not make the next new task start there too. The remembered mode never records
Full access (see the Full access guard in `specs/standalone-desktop.md`), and a new task always
starts with the Plan marker off. Model-selection continuity (the picker's **Recent** group and
the new-task model seed) is unchanged; this separation covers the permission mode only.

The unsent New Task composer is a single shared draft per workspace, including its mode; the
choice becomes the new tab's own state on its first send. Split (non-primary) panes keep their
own transient draft mode and never persist it.

Verification: `packages/ui/test/composerRecentModeSeparation.test.ts` (recording and seeding),
`packages/ui/test/permissionFullAccessGuards.test.ts` (Full access never remembered).

## Toolbar fit and pointer access

`ChatPromptEditor` owns the toolbar's layout, and `useComposerToolbarFit` derives its compact
presentation from the rendered width. The existing composer hooks remain the only owners of
the draft, model selection, permissions and menus. Layout measurement must not remount controls,
change settings, send a message or replace their command paths.

The fit decision accounts for both leading actions and every trailing action, including processing
tier, thinking, dictation and Send/Stop. Labels collapse in the order above, then the model label
may shorten or become an icon with its full accessible name and tooltip. The model trigger must
retain a visible pointer target. If the compact controls still cannot share a row, the toolbar
uses additional rows inside the composer; it never clips an enabled control or places it over
another control. Model/tier/thinking controls may wrap independently from Send/Stop. Increasing
the interface font size or narrowing a conversation pane recomputes the same layout. Widening
the pane restores labels when they fit.

When the groups need separate rows, leading labels are measured again against their complete
row and restored wherever they fit. The model label uses its own row's available width rather
than retaining the icon-only compromise made for the overflowing single row. Narrow panes still
use the existing compact labels; normal-width panes must not leave usable space empty while
hiding the model and permission labels.

Menus retain their existing popup ownership and focus restoration. Opening and dismissing one
must leave other controls clickable and the draft intact. Empty-draft Send and history navigation
without a destination retain their existing disabled behavior.

The model picker's existing open state suppresses its trigger tooltip while the menu is open.
Escape dismisses the active model menu on its first press and restores editor focus; a trigger
hint must not become the top dismissal layer after its menu opens. No separate hint/menu owner
or persisted setting is introduced.

## Composer visual hierarchy

Clean-pro phase 3b (2026-11-09) supersedes the permission strip: the Permission control is a borderless
ghost chip in the composer card's toolbar row (leading side, after the attach menu), with the "Ask other
AIs" chip (and, in a selection side chat, "Bring back to thread") beside it; nothing sits above or below
the card. The accessible name and tooltip keep "Permission" and the current mode. The stored Settings >
Appearance "Composer context" preference is kept and normalized but no longer has a switch, because the
control it moved is always in the toolbar. The shell is one elevated card (`rounded-2xl bg-card` with `shadow-sm`; Send and Stop are icon buttons). Owner-approved 2026-12-13 (quiet border): at rest the card carries the quiet `border-control-border` perimeter (foreground at 20%: 1.52:1 on the Light canvas, 1.80:1 Dim, 1.82:1 Dark) and `hover:border-control-border-hover`; the card is found at rest by its `bg-card` fill and shadow, its placeholder (`foreground-subtle`, >= 7.2:1 on the card in all three appearances) and the Send button, not by a 3:1 edge. While the editor has focus the card takes the 3:1 `border-input-border` and the unified 2px `outline-ring` focus outline (`outline-offset-1`; ring >= 6.2:1 against canvas and card in Light, Dim and Dark), so the field in use is never ambiguous. In the draft card with a project/branch header the outline belongs to the outer card, and the header/editor divider is the decorative `border-border` hairline. Increased contrast and the High contrast theme map `control-border` back to `input-border`. Brand border styling is reserved for active drag targets. At normal headroom the context meter lives in Options ("Context & account": the `Context usage` breakdown and the `Context window` meter with its withhold-tools, larger-window and on-device opt-in actions), not in the toolbar row; at amber/critical headroom the dedicated footer bar with a subtle divider still appears under the editor, so it stays distinct from KV cache telemetry in the status bar. The `Options` overflow trigger displays a leading sliders icon for visual parity with sibling toolbar chips.

The prompt remains the primary surface. Project and branch context sit in a padded header of
the same input card, with no overlapping second outline. A quiet separator distinguishes the
writing area from its controls. Model, permission and reasoning values stay readable when their
rows have room; secondary profiles compact first. The model label's visibility follows the
toolbar fit owner, not a competing container breakpoint. Its bounded text and tooltip retain
the selected model's identity, including long local file names.

While the draft has no content (no text, attachments or included context), the input card keeps
its quiet resting `control-border` outline when unfocused and the `input-border` edge plus the brand focus outline while the editor has focus. The draft suggestion chips under the card are `ghost` Buttons with the same quiet `border-control-border` perimeter on `bg-card` and the `bg-control-hover` hover fill.
The composer keeps owning the draft-content signal; focus, caret and keyboard behavior are
unchanged.

Dragging a file over the editor draws a full inset brand edge without changing layout. The
project and branch header keeps its hairline divider and the outer card keeps its focus outline.

All surfaces, borders, type sizes and focus treatments use the existing design tokens and
components. Suggestions use the shared Button, a comfortable pointer target and a visible
keyboard focus state. The Lexical editor, attachment paths, approvals, keyboard commands and
menu owners remain unchanged. This presentation change does not migrate or reset user settings.

Acceptance uses `tests/composer-toolbar-layout.electron.mjs` against the actual desktop renderer
with an isolated profile and a synthetic local provider. It measures visible hit targets and
clipping/overlap at multiple composer widths and interface font sizes, opens and dismisses each
configuration menu with pointer input, checks keyboard access and preserves an unsent draft.
The same check can target the packaged Applications executable. A synthetic provider qualifies
layout and interaction only; it does not establish native-model inference or offline acceptance.

## Connectors for this task

A task can turn individual MCP servers (connectors) off, or back on, without changing Settings or
any other task. The Settings MCP pages stay the global list; an agent profile's MCP scope stays the
upper bound (a server outside the profile cannot be turned on here).

- **Control.** A plug button in the composer's leading controls, shown for an existing task
  (not a draft, not a read-only pane). Its accessible name is "Connectors", or "Connectors (N off)";
  with servers off it also shows "N off". It opens a popover: "Connectors for this task. Turning one
  off hides its tools from this task only; Settings are unchanged." and one row per MCP server of
  the project (from `listWorkspaceMcpServerStatuses` in `status` mode, which never starts or
  connects a server) with its status when not connected and a switch ("Turn off <name> for this
  task"). A server this task turned off that the project no longer lists stays in the list, off,
  so it can be turned back on (`buildTaskConnectorRows`). A failed change is shown in the popover.
- **Command and owner.** The switch sends the v4 command `setTaskMcpServerEnabled { server,
  enabled }` (no base revision). The task's runtime owns the set (`task-mcp-servers.ts`): it saves
  the new set as the session entry `runtime/task_mcp_servers` first (a failed save changes
  nothing), then updates memory and records `TaskMcpServersChanged { disabledServers }`; the
  conversation projection turns that into `config.disabledMcpServers` (absent when none is off). An
  unchanged value records nothing. On resume the runtime restores the set from the latest entry.
  At most 100 servers of at most 200 characters.
- **Effect.** From the next model step (also in a running turn), the tools of a server that is off
  (MCP tools whose `mcpPresentation.serverName` matches) are in the step's hidden tools: they are
  not sent to the model, not listed by ToolSearch, and a call naming one is refused by the "only
  offered tools run" gate (`specs/tool-approvals.md`). Listing or reading that server's resources
  (`ListMcpResources`, `ReadMcpResource`, `@server:` mentions) fails with "MCP server <name> is
  turned off for this task." The connection itself is not closed (other tasks may use it).
- **Verification.** `apps/orvlet-cli/packages/core/test/task-mcp-servers.test.ts` (persist before
  change, event, resume, hidden tool names of that server only, resources refused and allowed again,
  failed save), `apps/orvlet-cli/packages/bootstrap/test/task-mcp-servers-projection.test.ts`
  (projection sets and clears `config.disabledMcpServers`, command payload and handler),
  `packages/ui/test/composerConnectors.test.ts` (rows).

## Prewarmed draft sessions

- **Behavior.** A pane showing a new-task draft asks the workspace's agent for a draft session
  (`createSession`, phase `draft`, not listed in the sidebar) before the user sends, so the first
  message does not wait for session start. Each draft pane owns one prewarmed session
  (`useDraftSessionPrewarm`, one coordinator per workspace, pane and transport). The first send
  promotes it (`beginPromotion` → the send command → `promote`) instead of creating another
  session; a prewarmed session that was never used is deleted (`deleteSession`) when the pane lets it
  go, and a promoted one is kept. Temporary chats never use a prewarmed session.
- **Verification.** `tests/draft-session-prewarm.test.ts`: the real hook in two panes dispatching to
  the real protocol agent: two prewarmed sessions, the first send answered in the prewarmed session
  without another `createSession`, the unused one deleted on unmount and the used one kept.

## Context size of a running task (row 2624)

The composer has a **Context size** menu (`v4-composer-context-limit`, beside Connectors) with **Model default** and
sizes from 4K to 256K tokens (sizes at or above the model's own window are not offered once it is known). It works
while the task is running or waiting on an approval; the transcript is never changed.

- **Command.** `switchContextLimit { tokens }` (`tokens` a whole number from 512 to 10,000,000, or `null` for the
  model's own window), handled next to `switchModelConfig` (`handlers/model-config.ts`) inside the same per-session
  model-configuration critical section. The same value answers `noop` / `config.unchanged`, like a model change.
  No `baseRevision`: the runtime owns the value.
- **Runtime** (`core/runtime/methods/context-limit.ts`). `setContextLimit` persists the value as the session entry
  `runtime/context_limit` before it changes in memory (a failed save changes nothing), then records `ModelSelected` for
  the current model with the additive optional `contextLimit` (`null` clears it) and `contextWindow` set to the
  smaller of the model's window and the limit. `resume` restores it. Before the compaction checks of every model
  step, `applyContextLimitForStep` replaces the step's model by `withServingContext(model, min(window, limit))` when the
  model is the session's chat model, so automatic compaction, the context meter and the safe budget use the limit from
  the next request on. A model with a smaller window than the limit keeps its own. Other models of the task (compaction,
  title, subagent models) are unaffected. A limit stays when the user switches the chat model.
- **Projection.** `config.contextLimit` (additive, absent when none) follows the field; an older `ModelSelected` without
  it leaves the value alone. The meter's window follows `contextWindow` as before.
- **Not changed:** the model's loaded window in the engine, saved provider settings, existing consumers of
  `ModelSelected`. Tests: `core/test/context-limit.row2624.test.ts`, `bootstrap/test/context-limit-command.row2624.test.ts`,
  real app `tests/fixtures/context-limit-real-app.row2624.mjs`.

## Control grouping (2026-11-03, UI council climb 2)

The conversation composer's footer carries one primary row and one
labelled overflow. Blind council rounds at the 9.5 bar scored the
previous two stacked rows of ~15 mixed labelled/icon-only controls as
the workspace cluster's top hierarchy and clarity drag; this section
defines the grouping that replaces them. It is a presentation change
only: every control keeps its command path, test id, tooltip and
keyboard behavior, and the fit owner above still decides label collapse
within the primary row.

- Primary row (always visible): attach (+), the permission control,
  the host's extra action when it has one ("Ask other AIs" or "Bring
  back to thread"), the model selector, the thinking/effort control,
  Options, dictation (icon only; its accessible name stays "Dictate"
  and its tooltip "Dictate (on-device)") and Send/Stop/Steer. These are the controls a sender
  touches most turns. Chips that change what Send does or protect data
  (next-turn model, multi-model count, privacy filter, machine) stay in
  the row but render only while active. The row has no vertical
  dividers: controls are separated by a 4px (`gap-1`) gap only, at
  every container size.
- Composer declutter (2026-12-13, visual retune): these moved from the
  row into Options, keeping their component, test id and command path:
  Live voice (Workspace > "Voice conversation"; while voice mode is
  running the button returns to the primary row so "End live voice"
  stays one click away; starting it from Options closes Options and
  returns keyboard focus to the composer's editor, so focus never
  drops to the page when the Options row leaves), the normal-headroom context meter (Context &
  account > "Context window"), the agent profile's generation defaults
  (Models > "Generation defaults"), the task preset note (Models >
  "Task preset") and the per-request speculation setting (Models >
  "Speculation", shown as "{value} · per request").
- **Options** — one labelled button opening a popover with the
  remaining composer controls (Design, connectors, context/tools
  toggles, proactive mode and any profile secondary to the current
  turn), each row labelled in full with its current state. Nothing in
  Options changes meaning; opening it never sends, clears or reorders
  the draft, and Escape returns focus to the editor like the other
  composer menus. The popover always fits the window: its height is
  capped by the room between the trigger and the window edge (8px
  collision padding, never more than 70% of the viewport) and its rows
  scroll inside it, so the first row ("Task options") stays reachable
  by pointer, wheel and keyboard (the focused panel scrolls with the
  arrow keys; Tab brings each row into view) in a short window.
- A control whose popover the user has pinned open by an existing
  setting keeps that behavior; grouping adds no persisted setting.
- The draft composer's single row is unchanged except that the same
  Options grouping applies where its controls exceed the primary set.

Acceptance: `tests/composer-toolbar-layout.electron.mjs` passes at all
its widths/font sizes, the Options popover opens/dismisses by pointer
and keyboard with the draft intact, stays inside a short (1280x560)
window with its first row reachable by scrolling, and a council recapture shows one
primary row plus the labelled Options button in both composers.
