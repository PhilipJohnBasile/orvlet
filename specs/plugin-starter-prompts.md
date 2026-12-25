# Plugin starter prompts (row 1676)

A plugin manifest (`.orvlet-plugin/plugin.json`, or the Claude/Codex manifest it falls back to,
`specs/plugin-sources.md`) may declare a short list of starter prompts. The installed plugin's page
in Settings → Plugins lists them; choosing one opens a **new task** with the prompt in the composer,
never sent automatically.

## Manifest field

```json
{ "name": "notes", "starterPrompts": ["Summarize today's notes", "Find notes about the launch"] }
```

- `starterPrompts` is an array of plain-text strings from the local plugin files. Each entry is
  trimmed; entries that are not strings, are empty, are longer than 300 characters or contain
  any control character (line breaks included) are dropped. At most the
  first 6 valid entries are kept. Nothing in the prompt is interpreted (no Markdown, links or
  template variables); it is text for the user to review.
- An invalid field never fails the plugin load; the loader keeps the valid entries.
- The field travels as `starterPrompts` on the plugin list entry (`plugins/list`, the strict
  `orvletPluginInfoSchema`), bounded to 6 strings of at most 300 characters.

## Plugin page

- The **Starter prompts** list appears on the installed plugin's page only while the plugin is
  installed **and enabled**. A disabled plugin, a plugin blocked by policy and a store listing that
  is not installed show none.
- Choosing a prompt calls the app's new-task action with `initialPrompt` set to exactly that text
  and no automatic submission (`submitInitialPrompt` is never set). The task opens in the active
  workspace with the user's normal permission mode; the user can edit or discard the text.
- Store listing example prompts (`examplePrompts` in a marketplace entry) are unchanged.

## Verification

- `apps/orvlet-cli/packages/adapters/test/plugin-starter-prompts-row1676.test.ts`: normalization
  and the loader keeping valid entries from a real plugin folder.
- `packages/ui/test/pluginStarterPrompts.row1676.test.tsx`: an installed enabled plugin's two
  prompts are listed, choosing one asks for a new task with that text unsent, a disabled plugin
  shows none.
- Real app: `tests/fixtures/v508-missing-rows-ui.mjs` (isolated Electron run).
