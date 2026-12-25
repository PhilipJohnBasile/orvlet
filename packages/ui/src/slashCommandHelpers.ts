/**
 * slashCommandHelpers — helper utilities used by SlashCommandPlugin.tsx
 */
import { $getRoot, $getSelection, $isRangeSelection, $isTextNode } from "lexical";
import type { AgentSummary, Locale, SkillSummary, OrvletSlashCommand } from "@orvlet/shared";
import {
  parseMcpSkillIdentifier,
  resolveSlashMenuSkills,
  type LocalSkillDescriptor,
  type McpSkillDescriptor,
  type SlashMenuCollision,
} from "@orvlet/shared/cli-and-ops/mcp-skill-slash-menu";
import type { MentionItem } from "@/mentions/mentionTypes.js";
import { mapSubagentsToMentionItemsForTest } from "@/mentions/providers/subagentsMentionProvider.js";
import { mapSkillsToMentionItemsForTest } from "@/mentions/providers/skillsMentionProvider.js";
import type { PromptInputSuggestionItem } from "./lib/promptInputTriggers.js";

export interface SlashCommandPluginProps {
  container?: HTMLElement | null;
  workspacePath: string;
  workspaceIdentity?: string;
  /** An existing session id; null/undefined means a new draft, which determines skill catalog authority. */
  sessionId?: string | null;
  disabled?: boolean;
  excludedCommandNames?: readonly string[];
  /**
   * App-local commands (such as `/side`). The command list remains the CLI catalog's source of truth; here only display-layer-only commands are allowed
   * to be added — commands whose UI behavior is implemented on selection only, which do not participate in sending and are not written back to the CLI command list.
   */
  appCommands?: readonly AppSlashCommand[];
  /** The task binding's current announced commands (row 3096); read-only snapshot projection. */
  externalAgent?: import("@/external-agents/externalAgentComposerCatalog.js").ExternalAgentComposerCatalog;
}

/** App-layer slash commands: selecting one executes a UI-only action (not inserted into the input, not sent). */
export interface AppSlashCommand {
  /** Command value (not including the leading `/`), e.g. "side". */
  value: string;
  /** Localized description, displayed directly in the `/` panel. */
  description: string;
  /** Additional search keywords; should include both Chinese and English aliases so that either input habit can find it. */
  keywords?: readonly string[];
  /** The behavior immediately following the order UI. */
  run: () => void;
  /**
   * An app command that takes an argument (`/boost <task>`): choosing it inserts this text instead
   * of running, and the composer handles the command when it is sent (specs/multi-agent-commands.md).
   */
  insertText?: string;
  /**
   * When what the user typed after `/` matches no command, skill or agent, the list offers this command as a last entry
   * ("Find “<text>” in capabilities…") and choosing it runs this with the typed text (row 2941).
   */
  runWithQuery?: (query: string) => void;
  /** The description of that last entry for a typed query. */
  queryDescription?: (query: string) => string;
}

export const APP_SLASH_QUERY_SUFFIX = ":query";
const APP_SLASH_SUGGESTION_ID_PREFIX = "app-slash:";
export const MCP_SKILL_SUGGESTION_ID_PREFIX = "mcp-skill:";

export function isMcpSkillSuggestion(suggestion: PromptInputSuggestionItem): boolean {
  return suggestion.id.startsWith(MCP_SKILL_SUGGESTION_ID_PREFIX) || suggestion.data?.origin === "mcp";
}

export function buildAppSlashCommandSuggestions(
  commands: readonly AppSlashCommand[],
): PromptInputSuggestionItem[] {
  return commands.flatMap((command) => {
    const value = normalizeSlashCommandValue(command.value);
    if (!value) {
      return [];
    }
    return [
      {
        id: `${APP_SLASH_SUGGESTION_ID_PREFIX}${value}`,
        trigger: "/",
        value,
        label: `/${value}`,
        description: command.description,
        keywords: [...new Set([value, command.description, ...(command.keywords ?? [])])],
      },
    ];
  });
}

export function isAppSlashCommandSuggestion(suggestion: PromptInputSuggestionItem): boolean {
  return suggestion.id.startsWith(APP_SLASH_SUGGESTION_ID_PREFIX);
}

/**
 * `/side` Posts Tagged: no father session to hang child, An auxiliary conversation must not start another auxiliary conversation,
 * Read-only viewport It is kept hidden consistent with the fixed entrance.
 */
export function shouldOfferSideSlashCommand(options: {
  isDraft: boolean;
  selectionSideChat: boolean;
  readOnly: boolean;
  isMobileViewport: boolean;
}): boolean {
  return (
    !options.isDraft && !options.selectionSideChat && !options.readOnly && !options.isMobileViewport
  );
}

export function normalizeSlashCommandValue(name: string): string {
  // Orvlet Agent In the distance it may be back "/init" as a command name.
  // UI of value You need to remove the front-guided curve, otherwise insert markdown It will become "//init", and influence / Panel is matched.
  return name.trim().replace(/^\/+/, "");
}

export function buildSlashSuggestions(commands: OrvletSlashCommand[]): PromptInputSuggestionItem[] {
  return commands.flatMap((command) => {
    const value = normalizeSlashCommandValue(command.name);
    // The UI used to keep its own allow-list (a `/goal` fallback and extra v4 entries), so when the CLI catalog was
    // missing some commands still appeared while `/init` and custom commands did not. The CLI protocol catalog is now
    // the single authority; the UI neither adds commands nor maintains an allow-list.
    if (!value) {
      return [];
    }
    return [
      {
        id: `slash:${value}`,
        trigger: "/",
        value,
        label: command.inputHint?.trim() || `/${value}`,
        description: command.description,
        keywords: [...new Set([value, command.name, command.description, command.inputHint ?? ""])],
      },
    ];
  });
}

export function buildSubagentSuggestions(
  agents: Array<
    Pick<
      AgentSummary,
      "id" | "name" | "description" | "path" | "scope" | "source" | "enabled" | "modelSelection"
    >
  >,
): PromptInputSuggestionItem[] {
  return mapSubagentsToMentionItemsForTest(agents).map((item) =>
    mapSubagentMentionItemToSuggestion(item),
  );
}

export type SlashMenuSkillCandidate = Pick<
  SkillSummary,
  "id" | "name" | "description" | "path" | "scope" | "pluginName" | "interface"
> & {
  qualifiedName?: string;
  mcpServer?: string;
};

export interface SlashMenuSkillCatalogResult {
  readonly suggestions: PromptInputSuggestionItem[];
  readonly collisions: readonly SlashMenuCollision[];
}

/**
 * Resolves local and external MCP-served (`server:skill`) skills for the desktop `/` menu through
 * the shared `resolveSlashMenuSkills` collision-quarantining resolver (row #3400).
 */
export function buildSlashMenuSkillCatalog(
  skills: readonly SlashMenuSkillCandidate[],
  extraMcpSkills: readonly McpSkillDescriptor[] = [],
  locale?: Locale,
): SlashMenuSkillCatalogResult {
  const localCandidates: SlashMenuSkillCandidate[] = [];
  const mcpDescriptors: McpSkillDescriptor[] = [];
  const mcpPathByQualifiedId = new Map<string, string>();
  const catalogMcpQualifiedIds = new Set<string>();
  const mirroredFromCatalog = new Set<string>();

  for (const skill of skills) {
    if (skill.mcpServer || skill.id.startsWith("orvlet:mcp:")) {
      const candidateId = skill.qualifiedName ?? (skill.mcpServer ? `${skill.mcpServer}:${skill.name}` : skill.name);
      const parsed = parseMcpSkillIdentifier(candidateId);
      if (parsed.ok && parsed.parsed.kind === "mcp" && parsed.parsed.server) {
        mcpDescriptors.push({
          server: parsed.parsed.server,
          skill: parsed.parsed.skill,
          description: skill.description,
        });
        catalogMcpQualifiedIds.add(parsed.parsed.qualifiedId);
        if (!mcpPathByQualifiedId.has(parsed.parsed.qualifiedId)) {
          mcpPathByQualifiedId.set(parsed.parsed.qualifiedId, skill.path);
        }
      } else {
        // Invalid MCP skill descriptors still flow into resolveSlashMenuSkills so they are recorded as collisions/rejected.
        mcpDescriptors.push({
          server: skill.mcpServer ?? "",
          skill: skill.name,
          description: skill.description,
        });
      }
      continue;
    }
    localCandidates.push(skill);
  }

  for (const extra of extraMcpSkills) {
    const parsed = parseMcpSkillIdentifier(`${extra.server}:${extra.skill}`);
    if (
      parsed.ok &&
      parsed.parsed.kind === "mcp" &&
      catalogMcpQualifiedIds.has(parsed.parsed.qualifiedId) &&
      !mirroredFromCatalog.has(parsed.parsed.qualifiedId)
    ) {
      // Deduplicate a single cross-channel mirror (runtime catalog + Local Host council channel)
      // without masking intra-source duplicate collisions.
      mirroredFromCatalog.add(parsed.parsed.qualifiedId);
      continue;
    }
    mcpDescriptors.push(extra);
  }

  const localMentionItems = mapSkillsToMentionItemsForTest(localCandidates, locale);
  const localDescriptors: LocalSkillDescriptor[] = [];
  for (const item of localMentionItems) {
    const parsed = parseMcpSkillIdentifier(item.value);
    if (parsed.ok && parsed.parsed.kind === "local") {
      localDescriptors.push({ name: parsed.parsed.skill, description: item.description });
    }
  }

  const resolution = resolveSlashMenuSkills(localDescriptors, mcpDescriptors);
  const quarantinedIds = new Set(resolution.collisions.map((collision) => collision.qualifiedId.toLowerCase()));

  const localSuggestions: PromptInputSuggestionItem[] = localMentionItems
    .filter((item) => !quarantinedIds.has(item.value.trim().toLowerCase()))
    .map((item) => ({
      id: item.id,
      trigger: "/",
      value: item.value,
      label: item.displayLabel ? `${item.displayLabel} ($${item.value})` : `$${item.value}`,
      description: item.description,
      keywords: [...new Set([...(item.keywords ?? []), "skill", "skills", item.value])],
      data: { ...item.data, origin: "local" as const },
    }));

  const mcpSuggestions: PromptInputSuggestionItem[] = resolution.entries
    .filter((entry): entry is typeof entry & { server: string } => entry.origin === "mcp" && Boolean(entry.server))
    .map((entry) => {
      const path = mcpPathByQualifiedId.get(entry.qualifiedId);
      return {
        id: `${MCP_SKILL_SUGGESTION_ID_PREFIX}${entry.qualifiedId}`,
        trigger: "/",
        value: entry.qualifiedId,
        label: entry.slashCommand,
        description: entry.description
          ? `MCP (${entry.server}) · ${entry.description}`
          : `MCP (${entry.server})`,
        keywords: [
          ...new Set([
            entry.qualifiedId,
            entry.slashCommand,
            entry.server,
            entry.skill,
            entry.description,
            "mcp",
            "skill",
            "skills",
          ]),
        ].filter((keyword) => keyword.length > 0),
        data: {
          origin: "mcp" as const,
          server: entry.server,
          ...(path ? { path } : {}),
        },
      };
    });

  return {
    suggestions: [...localSuggestions, ...mcpSuggestions],
    collisions: resolution.collisions,
  };
}

export function buildSkillSuggestions(
  skills: readonly SlashMenuSkillCandidate[],
  locale?: Locale,
  extraMcpSkills: readonly McpSkillDescriptor[] = [],
): PromptInputSuggestionItem[] {
  return buildSlashMenuSkillCatalog(skills, extraMcpSkills, locale).suggestions;
}

function mapSubagentMentionItemToSuggestion(item: MentionItem): PromptInputSuggestionItem {
  return {
    id: item.id,
    trigger: "/",
    value: item.value,
    label: item.label,
    description: item.description,
    keywords: [...new Set([...(item.keywords ?? []), "subagent", "agent"])],
    data: item.data,
  };
}

export function getTextAroundCursor() {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return null;
  }

  const anchor = selection.anchor;
  if (anchor.type !== "text") {
    return {
      textAfterCursor: "",
      textBeforeCursor: $getRoot().getTextContent(),
    };
  }

  const node = anchor.getNode();
  if (!$isTextNode(node)) {
    return null;
  }

  const textContent = node.getTextContent();
  return {
    textAfterCursor: textContent.slice(anchor.offset),
    textBeforeCursor: textContent.slice(0, anchor.offset),
  };
}
