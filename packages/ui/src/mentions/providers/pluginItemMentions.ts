import { parsePluginMentionItems } from "@orvlet/shared";
import type { MentionItem } from "../mentionTypes.js";

export interface PluginItemSource {
  pluginId: string;
  pluginName: string;
  enabled: boolean;
  mentionItems?: unknown;
}

function esc(text: string): string {
  return text.replace(/[[\]\\]/g, "\\$&");
}

/** Carrier naming the plugin: `[@Plugin: Title](plugin-item://pluginId/itemId)`. */
export function buildPluginItemMentionMarkdown(plugin: string, title: string, pluginId: string, itemId: string): string {
  return `[${esc(`@${plugin}: ${title}`)}](plugin-item://${encodeURIComponent(pluginId)}/${encodeURIComponent(itemId)})`;
}

export function buildPluginItemMentions(sources: PluginItemSource[], query: string): MentionItem[] {
  const q = query.trim().toLowerCase();
  const items: MentionItem[] = [];
  for (const source of sources) {
    if (!source.enabled) continue;
    for (const item of parsePluginMentionItems(source.mentionItems)) {
      const hay = `${item.title} ${item.description ?? ""} ${source.pluginName}`.toLowerCase();
      if (q && !hay.includes(q)) continue;
      items.push({
        id: `plugin-item:${source.pluginId}:${item.id}`,
        category: "plugins",
        label: `${source.pluginName}: ${item.title}`,
        description: item.description ?? "",
        value: item.content ?? item.title,
        markdown: buildPluginItemMentionMarkdown(source.pluginName, item.title, source.pluginId, item.id),
        keywords: [item.title, source.pluginName],
        data: { pluginId: source.pluginId },
      });
    }
  }
  return items;
}
