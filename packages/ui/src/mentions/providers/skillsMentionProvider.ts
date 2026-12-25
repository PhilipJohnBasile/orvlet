import { useMemo } from "react";
import type { Locale, SkillScope, SkillSummary, OrvletProvider } from "@orvlet/shared";
import type { MentionCategoryResult, MentionItem } from "@/mentions/mentionTypes.js";
import { filterMentionItemsWithOptions } from "@/mentions/mentionSearch.js";
import { buildSkillMentionMarkdown } from "@/mentions/mentionMarkdown.js";
import { useSkills } from "@/hooks/useSkills.js";
import { filterSkillsForProvider } from "@/lib/skillSourceFilter.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveSkillDisplayDescription, resolveSkillSourceLabel } from "@/lib/builtinSkillI18n.js";

type SkillMentionSource = Pick<SkillSummary, "id" | "name" | "description" | "path" | "scope" | "pluginName" | "interface"> & {
  mcpServer?: string;
};

export function mapSkillsToMentionItemsForTest(
  skills: SkillMentionSource[],
  locale?: Locale,
): MentionItem[] {
  const uniqueSkillsByName = new Map<string, (typeof skills)[number]>();
  const scopePriority: Record<SkillScope, number> = {
    workspace: 0,
    plugin: 1,
    user: 2,
  };
  for (const skill of skills) {
    // External MCP-served skills (`server:skill`, row #3400) are invoked through the `/` slash menu,
    // never flattened into `$skill` mentions.
    if (skill.mcpServer || skill.id.startsWith("orvlet:mcp:")) continue;
    const key = skill.name.trim().toLowerCase();
    const current = uniqueSkillsByName.get(key);
    // `$` The panel is the execution input, not the source management page.
    // The same skill comes from workspace/user/plugin Multiple routes, continuing all shows will allow users to see the same skill”Repeat the screen.
    // It is listed by name and priority workspace, The second plugin, The Last user; Settings The page still retains a full source list for management.
    if (!current || scopePriority[skill.scope] < scopePriority[current.scope]) {
      uniqueSkillsByName.set(key, skill);
    }
  }
  const uniqueSkills = [...uniqueSkillsByName.values()];

  return uniqueSkills.map((skill) => {
    const sourceLabel = resolveSkillSourceLabel(skill.scope, locale);
    const baseDescription = resolveSkillDisplayDescription(skill, locale);
    // The metadata file's short description replaces the SKILL.md description in the picker.
    const description = skill.interface?.shortDescription ?? baseDescription;
    const tail = skill.interface?.defaultPrompt ? ` — Try: ${skill.interface.defaultPrompt}` : "";
    return {
      id: `skill:${skill.id}`,
      category: "skills",
      label: skill.name,
      ...(skill.interface?.displayName ? { displayLabel: skill.interface.displayName } : {}),
      description: description ? `${sourceLabel} · ${description}${tail}` : `${sourceLabel}${tail}`,
      value: skill.name,
      markdown: buildSkillMentionMarkdown(skill.name, skill.path),
      keywords: [
        ...new Set([skill.name, skill.description, description, skill.scope, skill.interface?.displayName ?? ""]),
      ].filter((keyword) => keyword.length > 0),
      data: {
        path: skill.path,
        scope: skill.scope,
        ...(skill.interface?.brandColor ? { brandColor: skill.interface.brandColor } : {}),
        ...(skill.interface?.defaultPrompt ? { defaultPrompt: skill.interface.defaultPrompt } : {}),
        // Only a short symbol is shown; an icon file path is never loaded into the picker.
        ...(skill.interface?.icon && skill.interface.icon.length <= 8 && !/[\\/.]/u.test(skill.interface.icon)
          ? { icon: skill.interface.icon }
          : {}),
      },
    };
  });
}

export function getEnabledSkillMentionItems(
  skills: Array<SkillMentionSource & { enabled: boolean }>,
  provider: OrvletProvider,
  locale?: Locale,
): MentionItem[] {
  return mapSkillsToMentionItemsForTest(
    filterSkillsForProvider(skills, provider).filter((skill) => skill.enabled),
    locale,
  );
}

export function useSkillsMentionProvider(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  sessionId: string | null,
  provider: OrvletProvider,
  query: string,
  enabled: boolean,
  requireQuery: boolean,
  emptyText: string,
  title: string,
): MentionCategoryResult {
  const { locale } = useOrvletIntl();
  const { skills, loading, error } = useSkills({
    workspacePath,
    workspaceIdentity,
    sessionId,
    enabled,
  });

  const allItems = useMemo(
    () => getEnabledSkillMentionItems(skills, provider, locale),
    [locale, provider, skills],
  );

  const items = useMemo(
    () =>
      filterMentionItemsWithOptions(allItems, query, {
        requireQuery,
      }),
    [allItems, query, requireQuery],
  );

  return {
    items: enabled ? items : [],
    loading,
    error: error ? new Error(error) : null,
    emptyText,
    title,
  };
}
