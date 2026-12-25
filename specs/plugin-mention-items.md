# Plugin-exposed @ items (row 2383)

A plugin manifest may declare `mentionItems`: a bounded list of searchable items (`id`, `title`, optional
`description`, optional `content`). Declaring items grants nothing; the user picks one explicitly.

- Protocol: `pluginMentionItemSchema` / `PluginMentionItem` in `packages/shared/src/plugin-mention-items.ts`
  (runtime-validated; at most 200 items per plugin, content capped at 8,000 chars; invalid entries are dropped).
- Search: typing `@` shows items from enabled plugins matched on title, description and plugin name
  (`buildPluginItemMentions`, `packages/ui/src/mentions/providers/pluginItemMentions.ts`). Disabled plugins expose nothing.
- Attachment: the chosen item is carried as `[@Plugin: Title](plugin-item://pluginId/itemId)` so the plugin is named
  in the attachment; its `content` (if any) is attached as context on send.
- Status: protocol, search and carrier are implemented; the manifest loader wiring and a real plugin run are not.
