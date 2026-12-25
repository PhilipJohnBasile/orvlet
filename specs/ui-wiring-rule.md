# UI wiring rule (row W-1)

Rule: a user-facing backend capability must be reachable from the command palette or from a home surface (docs/design/workshop-2026-10-31, row W-1). A capability that exists only in the backend is a defect.

## Registry
`packages/ui/src/lib/capabilityRegistry.ts` lists capabilities as `{ id, paletteCommandId, homeSurface }`. It lives in the UI package because it references settings section ids and quick-pick command ids, which `packages/shared` cannot import. It is seeded only from existing settings sections (53 on desktop); no capability is invented. Today a home surface is a settings section. Palette commands exist for four of them (general, appearance via theme switching, skills, MCP); the rest have `paletteCommandId: null` until the Phase 1 palette work (P0-1) adds them.

## Exemptions
`CAPABILITY_EXEMPTIONS` is empty. An exemption needs a written reason of at least 20 characters, must refer to a registered capability, and there can be at most five.

## Test
`packages/ui/test/capabilityWiring.test.ts` fails when: an id is duplicated; an entry has neither a palette command nor a home surface; a named palette command is not produced by `createQuickPickCommands`; a named settings section does not exist; or a settings section is not registered (so adding a section forces a registry entry).

Run: `pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/capabilityWiring.test.ts`

## Status
PARTIAL. Covers settings sections only; agent tools, services and IPC areas are not yet enumerated, and the palette lacks per-section commands.
