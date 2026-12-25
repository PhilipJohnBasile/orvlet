# Feature discoverability: labeled destinations and a settings index

Status: adopted 2026-11-03. Evidence: the full-app UI council deep dive
(`specs/ui-council-hill-climb.md` method; 15 surfaces captured by
`tests/fixtures/ui-council-tour.mjs`, five blind delegates). Fresh-eyes
findability scored 1/10 for training a model, comparing models, and
adding a model provider/API key. The owner reports the same from use:
3,087 tracked features feel hidden.

## Why features are hidden (mapped from the checkout)

- The new layout dispersed most settings to contextual surfaces
  (`packages/ui/src/lib/settingsRedirects.ts`): of ~60 settings sections,
  only ~15 live on the six Settings pages; the rest live in composer
  popovers, pane header menus, the project menu, the command palette, the
  status bar, Studio, and the Capabilities sheet. Each home is sensible
  in context; none is findable from Settings, and Settings has no search
  or index of its own (settings search exists only inside Command
  Center, `CommandCenterSettingsResults.tsx`).
- Whole destinations (Studio, Rooms, Work chat) are reached only from a
  task-list organize/sort dropdown in the sidebar
  (`WorkspaceSidebar.tsx`, `sidebar-view-menu`), below sort options and
  "Customize sidebar…". Nothing on the draft home names them.
- The pinned sidebar shortcuts (agents, automations, plugins) are
  icon-only by spec (`specs/sidebar-organization.md`); tooltips are the
  only labels.

## Changes (this slice)

1. **Labeled Tools block below the task list.** The sidebar keeps the
   project and task list at the top and shows a compact, full-width
   **Tools** block above the footer: Studio, Models, Compare models,
   Rooms, Work chat, Schedules, Agents and Plugin Marketplace,
   each an icon plus its full name and each rendered only when its
   handler exists. Every destination is still one click and every label
   stays visible; the block wraps only when the rail is narrower than a
   row. The pinned shortcut buttons are hidden while the block renders,
   because they would offer the same destinations twice; if the block
   does not render (no handlers), the stored pinned shortcuts remain
   available next to the palette. The View menu entries stay (existing
   deep links, shortcuts and tests keep working). This amends
   `specs/sidebar-organization.md`: the fixed destination block sits
   after the task/file area, not in the header, and is not part of
   sidebar customization in this slice.
2. **An A–Z settings index.** The Settings navigation gains an
   "All settings" entry after About (pages layout). It lists every
   settings section from the page config with its home from
   `SETTINGS_SECTION_HOMES` — the page it lives on, or the contextual
   surface note ("Models: Connections") — filterable by text, sorted
   A–Z. Choosing a row navigates through the existing
   `setActiveSettingsSection` path (page-homed sections land on their
   page; surface-homed sections land on their section with the existing
   moved note). The index is a finder, not a second copy of any setting:
   it owns no state beyond the filter text, and the row model is pure
   (`packages/ui/src/lib/settingsIndex.ts`).
3. **Settings nav label color.** Nav labels inherit the button state
   color (callers no longer force `text-foreground`), completing the
   climb-1 active-row fix.
4. **Switch off state.** The unchecked track uses the neutral
   `secondary` token instead of a 30% primary tint, keeping the inset
   ring; a pink off state reads as "on" next to saturated red on states
   (the other switch in the codebase, AutomationSwitchToggle, already
   uses a neutral off track).
5. **Draft starter chips wrap.** Prompt suggestion chips size to their
   text and wrap to a second row instead of truncating every chip —
   including short ones — in a single nowrap row.

## Out of scope here

- Moving any setting's home or regrouping the six pages. The
  "Settings have moved" card is retired (P6-2) and is not shown.
- Making destinations customizable or adding them to the draft greeting
  surface; the sidebar rows are the persistent map.
- Navigating from the index directly into contextual surfaces (opening a
  composer popover from Settings); the note names the home today.

## Verification

- `tests/settings-index.test.ts`: every section of the typed homes
  record appears once in the index rows, A–Z order holds, and filtering
  matches titles and home notes.
- Typecheck and lint on touched packages; the deep-dive tour fixture
  recaptures the sidebar and settings index for the next council round.
