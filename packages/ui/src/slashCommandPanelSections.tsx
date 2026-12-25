import { useMemo } from "react";
import type { IntlInstance } from "@/i18n/IntlProvider.js";
import type { PromptInputSuggestionItem } from "@/lib/promptInputTriggers.js";
import {
  type MentionPanelOption,
  type MentionPanelSection,
} from "@/mentions/components/MentionPanel.js";
import { isMcpSkillSuggestion } from "@/slashCommandHelpers.js";

export function useSlashCommandMentionPanelSections(
  intl: IntlInstance,
  commandsLength: number,
  filteredCommandSuggestions: PromptInputSuggestionItem[],
  filteredAgentCommandSuggestions: PromptInputSuggestionItem[],
  agentTitle: string | undefined,
  filteredSkillSuggestions: PromptInputSuggestionItem[],
  skillsLoading: boolean,
  skillsError: string | null,
  filteredSubagentSuggestions: PromptInputSuggestionItem[],
  subagentsLoading: boolean,
  subagentsError: string | null,
): MentionPanelSection[] {
  return useMemo(
    () => [
      {
        id: "commands",
        title: intl.formatMessage({ id: "chat.slash.commands.title" }),
        options: filteredCommandSuggestions.map<MentionPanelOption>((suggestion) => ({
          id: suggestion.id,
          label: `/${suggestion.value}`,
          description: suggestion.description,
          content: (
            <span className="flex min-w-0 flex-1 items-center gap-3">
              <span className="inline-flex min-w-24 shrink-0 items-center">
                <span className="truncate rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-sm font-medium text-foreground">
                  {`/${suggestion.value}`}
                </span>
              </span>
              <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
                {suggestion.description}
              </span>
            </span>
          ),
        })),
        loading: false,
        emptyText:
          commandsLength === 0
            ? intl.formatMessage({ id: "chat.slash.emptyUnavailable" })
            : intl.formatMessage({ id: "chat.slash.emptyResults" }),
      },
      // Row 3096: the bound external agent's own commands, grouped under the agent's title.
      ...(agentTitle && filteredAgentCommandSuggestions.length > 0
        ? [{
            id: "external-agent",
            title: agentTitle,
            options: filteredAgentCommandSuggestions.map<MentionPanelOption>((suggestion) => ({
              id: suggestion.id,
              label: `/${suggestion.value}`,
              description: suggestion.description,
              content: (
                <span className="flex min-w-0 flex-1 items-center gap-3">
                  <span className="inline-flex min-w-24 shrink-0 items-center">
                    <span className="truncate rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-sm font-medium text-foreground">
                      {`/${suggestion.value}`}
                    </span>
                  </span>
                  <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
                    {suggestion.description}
                  </span>
                </span>
              ),
            })),
            loading: false,
            emptyText: intl.formatMessage({ id: "chat.slash.emptyResults" }),
          }]
        : []),
      {
        id: "skills",
        title: intl.formatMessage({ id: "chat.slash.skills.title" }),
        options: filteredSkillSuggestions.map<MentionPanelOption>((suggestion) => {
          const isMcpSkill = isMcpSkillSuggestion(suggestion);
          const displayToken = isMcpSkill
            ? `/${suggestion.value}`
            : suggestion.label.startsWith("$")
              ? `$${suggestion.value}`
              : suggestion.label;
          return {
            id: suggestion.id,
            label: isMcpSkill ? `/${suggestion.value}` : `$${suggestion.value}`,
            description: suggestion.description,
            content: (
              <span className="flex min-w-0 flex-1 items-center gap-3">
                <span className="inline-flex min-w-24 shrink-0 items-center gap-1.5">
                  {suggestion.data?.icon ? (
                    <span className="shrink-0 text-ui-base" aria-hidden="true" data-testid="skill-picker-icon">
                      {suggestion.data.icon}
                    </span>
                  ) : null}
                  {suggestion.data?.brandColor ? (
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: suggestion.data.brandColor }}
                      aria-hidden="true"
                      data-testid="skill-picker-color"
                    />
                  ) : null}
                  <span
                    className="truncate rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-sm font-medium text-foreground"
                    data-mcp-skill={isMcpSkill ? suggestion.value : undefined}
                  >
                    {displayToken}
                  </span>
                </span>
                <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
                  {suggestion.description}
                </span>
              </span>
            ),
          };
        }),
        loading: skillsLoading,
        loadingText: intl.formatMessage({ id: "chat.mention.category.loading" }),
        emptyText: intl.formatMessage({ id: "chat.slash.skills.empty" }),
        errorText: skillsError,
      },
      {
        id: "subagents",
        title: intl.formatMessage({ id: "chat.slash.subagents.title" }),
        options: filteredSubagentSuggestions.map<MentionPanelOption>((suggestion) => ({
          id: suggestion.id,
          label: suggestion.value,
          description: suggestion.description,
          content: (
            <span className="flex min-w-0 flex-1 items-center gap-3">
              <span className="inline-flex min-w-24 shrink-0 items-center">
                <span className="truncate rounded-md bg-surface px-1.5 py-0.5 font-mono text-ui-sm font-medium text-foreground">
                  {suggestion.value}
                </span>
              </span>
              <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">
                {suggestion.description}
              </span>
            </span>
          ),
        })),
        loading: subagentsLoading,
        emptyText: intl.formatMessage({ id: "chat.slash.subagents.empty" }),
        errorText: subagentsError,
      },
    ],
    [
      agentTitle,
      commandsLength,
      filteredAgentCommandSuggestions,
      filteredCommandSuggestions,
      filteredSkillSuggestions,
      filteredSubagentSuggestions,
      intl,
      skillsError,
      skillsLoading,
      subagentsError,
      subagentsLoading,
    ],
  );
}
