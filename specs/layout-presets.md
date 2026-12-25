# Layout presets

Ledger row 2101 (JetBrains ThinkRail, clean-room, behaviour only). Builds on `specs/side-pane-layout.md`
(dock, split direction, lower-region kinds, lower ratio); it adds a named-preset layer and removes nothing.

Settings > Appearance shows a **Layout presets** group:

- Built-in cards **Balanced** (right dock, even split, the default), **Focus** (small second region) and
  **Review** (left dock, output and background tasks in a short second region).
- User-saved presets: **Save current layout** captures the live dock, direction, lower kinds and ratio
  under a name (trimmed, collapsed whitespace, 40 characters, unique case-insensitively, at most 16).
  Saved presets live in this window's local storage (`orvlet-layout-presets:v1`), are validated on read
  (unusable entries dropped, ratio clamped, unknown tab kinds removed) and can be deleted.
- The card whose frame equals the live layout is marked **Applied** (ratio within 0.005, lower-kind order
  ignored); its Apply button is disabled. A layout that matches none shows no mark.
- **Apply** and **Reset layout** (applies Balanced) each ask one confirmation, then replace the frame in
  one store update (`applyFrame`). Open tabs, files, drafts and the one-time suggestion flag are untouched.

Pure rules are in `lib/layoutPresets.ts`; the UI is `settings/LayoutPresetsGroup.tsx`.

## Group geometry

A saved preset also captures the shape of the side pane's explicit group tree (`groups`): the splits,
their directions and ratios and which of the four group slots they use, never any tabs. A single
group is stored as `null`. The built-in cards leave the current groups alone (they have no `groups`).
The applied mark compares geometry only when both the preset and the live pane carry it (ratio
within 0.005, split ids ignored).

`useAppPanels` publishes the live shape of the active scope to `useSidePaneGroupGeometryBridge`, and
applies a pending request with `applySidePaneGroupGeometry`: groups of the new shape that existed keep
their tabs, tabs of a group the shape lacks move to its first group, a `null` shape merges back to one
group, and nothing is closed. Saved presets stay renderer-local and cannot be renamed (delete and save
again).

## Executed

- `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/layoutPresets.row2101.test.tsx packages/ui/test/layoutPresetGeometry.row2101.test.tsx`: 9 tests, 9 pass (geometry round trip, tab preservation, one-confirm Apply and Reset through the real Settings group).
- `pnpm exec tsc -b packages/ui`: no errors.

## Not run

Real Electron Settings page, the confirm dialog interaction.

## Real-app run (second pass)

ROWS=2101 passes: cards, saved two-group preset, one confirmation for Apply and Reset, geometry restored.
