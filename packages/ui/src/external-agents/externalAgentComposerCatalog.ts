// The composer's read-only view of the task binding's announced commands (row 3096). The conversation
// snapshot is the only source; nothing here caches or executes external-agent commands.
import type { PromptInputSuggestionItem } from "@/lib/promptInputTriggers.js";
import type { MentionItem } from "@/mentions/mentionTypes.js";
import { normalizeSlashCommandValue } from "@/slashCommandHelpers.js";

export interface ExternalAgentComposerCommand {
  name: string;
  description: string;
  inputHint?: string;
}

export interface ExternalAgentComposerCatalog {
  id: string;
  title: string;
  bindingGeneration?: number;
  commands: readonly ExternalAgentComposerCommand[];
}

export const EXTERNAL_AGENT_COMMAND_ID_PREFIX = "external-agent-command:";
export const EXTERNAL_AGENT_SKILL_ID_PREFIX = "external-agent-skill:";

function commandEntry(
  command: ExternalAgentComposerCommand,
): { skill: boolean; value: string } | undefined {
  const trimmed = command.name.trim();
  if (!trimmed) return undefined;
  const skill = trimmed.startsWith("$");
  const value = normalizeSlashCommandValue(skill ? trimmed.slice(1) : trimmed);
  return value ? { skill, value } : undefined;
}

/** Non-dollar commands for the `/` panel; the panel groups them under the agent's title. */
export function buildExternalAgentCommandSuggestions(
  catalog: ExternalAgentComposerCatalog | undefined,
): PromptInputSuggestionItem[] {
  if (!catalog) return [];
  const seen = new Set<string>();
  const suggestions: PromptInputSuggestionItem[] = [];
  for (const command of catalog.commands) {
    const entry = commandEntry(command);
    if (!entry || entry.skill || seen.has(entry.value)) continue;
    seen.add(entry.value);
    suggestions.push({
      id: `${EXTERNAL_AGENT_COMMAND_ID_PREFIX}${catalog.id}:${entry.value}`,
      trigger: "/",
      value: entry.value,
      label: `/${entry.value}`,
      description: command.description,
      keywords: [
        ...new Set([
          entry.value,
          command.name,
          command.description,
          command.inputHint ?? "",
          catalog.title,
        ]),
      ].filter((keyword) => keyword.length > 0),
    });
  }
  return suggestions;
}

/** Dollar-prefixed commands for the existing `$` skill panel. */
export function buildExternalAgentSkillItems(
  catalog: ExternalAgentComposerCatalog | undefined,
): MentionItem[] {
  if (!catalog) return [];
  const seen = new Set<string>();
  const items: MentionItem[] = [];
  for (const command of catalog.commands) {
    const entry = commandEntry(command);
    if (!entry || !entry.skill || seen.has(entry.value)) continue;
    seen.add(entry.value);
    const description = command.description.trim()
      ? `${catalog.title} · ${command.description}`
      : catalog.title;
    items.push({
      id: `${EXTERNAL_AGENT_SKILL_ID_PREFIX}${catalog.id}:${entry.value}`,
      category: "skills",
      label: `$${entry.value}`,
      description,
      value: entry.value,
      markdown: `$${entry.value}`,
      keywords: [
        ...new Set([entry.value, command.name, command.description, catalog.title]),
      ].filter((keyword) => keyword.length > 0),
    });
  }
  return items;
}

export function isExternalAgentCommandSuggestionId(id: string): boolean {
  return id.startsWith(EXTERNAL_AGENT_COMMAND_ID_PREFIX);
}

export function isExternalAgentSkillItemId(id: string): boolean {
  return id.startsWith(EXTERNAL_AGENT_SKILL_ID_PREFIX);
}
