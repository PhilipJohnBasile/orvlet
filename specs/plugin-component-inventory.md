# Plugin component inventory and context cost

Row 1772. Extends row 1379 (content scan of skills and plugins before install) and the plugin page
of Settings > Plugins. Everything is read locally from the plugin's own folder; nothing is
started or run to build the list.

## The inventory

A plugin's page lists, in one section per kind, what the plugin adds:

| Section | Source in the plugin folder |
| --- | --- |
| Agents ("Subagents") | `agents/*.md` and manifest `agents` |
| Commands | `commands/*.md` and manifest `commands` |
| Skills | `skills/*/SKILL.md` and manifest `skills` |
| Hooks | event names of manifest `hooks` and the hooks file |
| MCP servers | manifest `mcpServers` and `.mcp.json` |
| Language servers | manifest `lspServers` and `.lsp.json` (name, with the command as description) |

The list is the same before and after install: a plugin that is not installed yet is described
by `plugins/describe` (the CLI reads the marketplace copy), an installed plugin by its own
`components` from `plugins/list`. Both come from `enumeratePluginComponents`
(`apps/orvlet-cli/packages/adapters/src/plugins/plugin-components.ts`); the `lsp` kind is new and
older agents simply omit it. A malformed `.lsp.json` is skipped.

## The estimated cost

Above the sections the page shows one summary (`PluginContextCostSummary`):

- **Adds** the count of each kind ("Adds agents: 1, commands: 2, skills: 2, hooks: 1, MCP servers:
  1, language servers: 1").
- **Estimated cost: about N tokens in every task**, from `estimatePluginContextCost`
  (`packages/shared/src/plugin-context-cost.ts`, pure): the name and description of each skill
  (they are in every task's skill list) plus the name and description of each agent (they are in
  the Agent tool's description), at about four characters a token. It says it is an estimate.
- Commands are typed by the user and hooks run outside the model's context, so they add 0 tokens.
- MCP and language servers: their tool definitions are counted when the plugin connects them,
  which the plugin's definition does not say, so the page reports the number of such servers and
  says their definitions are counted once connected; it does not invent a figure.

## Verification

- `apps/orvlet-cli/packages/adapters/test/plugin-component-inventory-row1772.test.ts`: a real plugin
  folder lists all six kinds, manifest and `.lsp.json` language servers in order, and bad input adds
  nothing.
- `packages/ui/test/pluginComponentInventoryCost.test.ts`: the estimate, the groups before install
  (describe) and after install (list) being identical and ordered, and the rendered summary.
