// Plugin-exposed searchable @ items (specs/plugin-mention-items.md, row 2383).
import { z } from "zod";

export const PLUGIN_MENTION_ITEMS_MAX = 200;
export const PLUGIN_MENTION_CONTENT_MAX_CHARS = 8_000;

export const pluginMentionItemSchema = z.object({
  id: z.string().min(1).max(200),
  title: z.string().min(1).max(200),
  description: z.string().max(500).optional(),
  content: z.string().max(PLUGIN_MENTION_CONTENT_MAX_CHARS).optional(),
});
export type PluginMentionItem = z.infer<typeof pluginMentionItemSchema>;

/** Validate a manifest `mentionItems` value; invalid entries are dropped, the list is capped. */
export function parsePluginMentionItems(raw: unknown): PluginMentionItem[] {
  if (!Array.isArray(raw)) return [];
  const out: PluginMentionItem[] = [];
  for (const entry of raw) {
    const parsed = pluginMentionItemSchema.safeParse(entry);
    if (parsed.success) out.push(parsed.data);
    if (out.length >= PLUGIN_MENTION_ITEMS_MAX) break;
  }
  return out;
}
