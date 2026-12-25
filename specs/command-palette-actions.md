# Command palette: scopes, actions and the Cmd+K decision (row 3195)

The command center is the palette. It searches tasks, message text, projects, settings pages, files and
actions in one list, and its scope prefixes narrow it.

## Shortcut decision

Row 3195 asks for `mod+K`; row 2045 (`specs/attention-switcher.md`) gave `Cmd/Ctrl+K` to the attention
switcher. The two cannot share a chord, so the current map stands:

- `openCommandCenter`: `Cmd/Ctrl+Shift+P`. This is the palette of this spec.
- `openAttentionSwitcher`: `Cmd/Ctrl+K`.

Both are ordinary shortcut commands, rebindable in Settings → Keyboard. Someone who wants the palette on
`Cmd/Ctrl+K` rebinds `openCommandCenter` there (the shortcut registry reports the clash and offers to
replace). Orvlet does not hard-wire a chord that another shipped row already owns.

## What the palette lists

- Tasks ("conversations"), ranked by the remembered picks (`commandCenterPicks.ts`: points that fade with a
  one-week half-life, kept in this device's local storage), then recency. Message-body hits show a snippet
  and open the task at the matching turn (row 2500, `specs/session-search.md`).
- Recent changes, terminals, files, and settings pages (`CommandCenterSettingsResults.tsx`, row P01).
- Actions (`quickpick/quickPickCommands.ts`): New task, New temporary chat (a task without a project),
  Open workspace (add a project), **Clone project…**, Go to file (the `@` scope), Search files on this Mac,
  Find in files (side pane), Open settings, **Open usage**, **Open appearance settings**, Switch theme, **Switch color theme…**,
  Check out pull request…, and the rest of the registry.
- `>` shows actions only; `#` conversations; `@` files; `!` terminals. The prefix is stripped from the
  query and the scope chip shows it. A **Models** scope tab focuses the palette on model switching,
  reasoning depth and local Orvlet Engine controls.

## Color theme switcher

**Switch color theme…** opens a searchable list of built-in and seasonal themes with three-tone
swatches and mood descriptions. Moving the highlight with the arrow keys (or pointer) previews that
theme in the window’s current appearance, with the current accent and contrast preferences.
The switcher owns the transient highlight and its document-local palette overlay. It does not
call the settings service, update the boot cache, or broadcast while previewing. Escape, external
dismissal, and unmount remove the overlay to reveal the committed palette, including any newer
settings applied during preview. Enter or clicking a result removes the overlay and sends the
existing appearance patch for the chosen theme family. Saved slot and seasonal rules retain their
precedence and the switcher names the rule when one is active.

## Models, reasoning depth and local Orvlet Engine execution actions

From the palette (in **All** and **Actions** when searching, and immediately in the **Models** scope tab):

- **Switch active conversation model**: lists enabled, non-hidden models from the active workspace's
  `ModelSelectionView` (honoring `modelPickerVisibility`, pinned order, and keeping the active model
  visible; remote workspaces use their own remote `ModelSelectionView`). Resident Orvlet Engine models
  carry the **Loaded** indicator from `resolveResidentLocalModelIndex` (read once from
  `providerSettingsService.getOrvletEngineState()` on palette open; never polled and never starts the
  engine). Typing `<model> <level>` (for example `opus high`) offers one-step model + reasoning level
  entries for models that declare that level. Selecting a model dispatches through the workspace-scoped
  composer handoff channel (`workspaceIdentity?.trim() || workspacePath`), keeping the active
  `SessionPane` / `useDraftConfigControl` as the sole owner of composer model state and preserving
  row 3224 (no provider-name literals in `packages/ui/src/v4/composer/`).
- **Switch reasoning depth**: lists the reasoning levels declared by the active conversation's current
  model (when two or more levels are declared) and applies the chosen level through the same
  workspace-scoped composer handoff channel without forcing the user into nested toolbar menus.
- **Local Orvlet Engine controls** (local desktop workspaces only, when the engine is not unavailable):
  - **Unload local model** when the engine is running with a resident model (`unloadOrvletEngineModel`).
  - **Load local model** for installed chat models (`loadOrvletEngineModel`). Opening the palette never
    auto-starts a stopped engine: `listOrvletEngineModels(false)` is called only when
    `getOrvletEngineState()` already reports `process === "running"`; while stopped, load actions are
    derived solely from models already configured on the Orvlet Engine provider in `ModelSelectionView`.
    Only an explicit user selection triggers `loadOrvletEngineModel`.

New in this row: `Clone project…` opens the Clone repository dialog from anywhere, `Open usage` and `Open
appearance settings` open those Settings pages. They are plain registry entries; no network request is
made until the user confirms the clone dialog.

## Not applicable

"WSL folder" is a Windows-only entry (Windows Subsystem for Linux). Orvlet ships for macOS here; the
entry would never be reachable, so it is not added.

## Verification

Executed: `tests/fixtures/command-palette-real-app.row3195.mjs` (real Electron app, disposable profile,
scripted loopback model); receipt under `docs/parity-workstreams/receipts/row3195-20261109-q-quick/`.
Not run: Windows.

## Council

**Open Council** opens the Council workbench. **New council session…**
opens its setup for the current local workspace without running models.
See `specs/model-council.md`.
