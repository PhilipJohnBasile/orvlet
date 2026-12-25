# Domain judgment packs on demand (row 2968)

`@orvlet/shared/judgment-packs` ships the judgment canons of an earlier project by the same author (core, fullstack and
security; MIT, owner-authored, `NOTICE.md`; converted to `@orvlet/shared/soul-canons` data, examples left out).
They are **data until asked for**:

- `listJudgmentPacks(graph)` lists each pack with its version, module and criterion counts, how many criteria need verified
  evidence, and whether it is loaded. It loads nothing.
- `loadJudgmentPack(graph, slug, {mountOn?, required?})` creates the soul and publishes the pack's version (writer
  `system`; immutable, so loading again changes nothing) and, only when `mountOn` names a target, mounts it pinned to that
  version. An unknown slug is an error that names the available packs.
- A loaded pack judges work like any soul (`specs/soul-canons.md`): its evidence-required criteria need verified evidence.


Loading a new version of a pack preserves the previously published version and existing
version-pinned mounts.

The `brain` MCP server offers them as `brain_pack_list` and `brain_pack_load` (`specs/orvlet-brain-mcp.md`): the agent
loads a pack when the work calls for it (for example security before reviewing a change to authentication). Tests:
`tests/judgment-packs.row2968.test.ts`, `tests/brain-mcp-server.row2971.test.ts`; real app run:
`tests/fixtures/brain-mcp-real-app.row2971.mjs`.
