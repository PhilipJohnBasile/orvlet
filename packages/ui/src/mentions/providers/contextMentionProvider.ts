import { useEffect, useMemo, useState } from "react";
import type { OrvletMcpResourceEntry } from "@orvlet/shared";
import type { MentionCategoryResult, MentionItem } from "@/mentions/mentionTypes.js";
import { filterMentionItemsWithOptions } from "@/mentions/mentionSearch.js";
import { buildMcpResourceMentionMarkdown } from "@/mentions/mentionMarkdown.js";
import { useWorkspaceServicesResolution } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

/**
 * The `@` panel's context section (specs/composer-context-references.md): the working tree diff,
 * a commit reference and the MCP resources of the task's connected servers
 * (specs/mcp-resources.md). Inserting one only writes text; the runtime runs the matching tool,
 * with its approval, when the message is sent.
 */
export interface ContextMentionLabels {
  diffLabel: string;
  diffDescription: string;
  commitLabel: string;
  commitDescription: string;
  /** Branch diff, diagnostics and symbols; absent in older callers, which then offer only diff and commit. */
  branchDiffLabel?: string;
  branchDiffDescription?: string;
  diagnosticsLabel?: string;
  diagnosticsDescription?: string;
  symbolsLabel?: string;
  symbolsDescription?: string;
  ruleLabel?: string;
  ruleDescription?: string;
  resourceDescription: (server: string) => string;
}

export function buildContextMentionItems(
  resources: readonly OrvletMcpResourceEntry[],
  labels: ContextMentionLabels,
): MentionItem[] {
  const items: MentionItem[] = [
    {
      id: "context:diff",
      category: "context",
      label: "diff",
      displayLabel: labels.diffLabel,
      description: labels.diffDescription,
      value: "diff",
      markdown: "@diff",
      keywords: ["diff", "changes", "working tree", "git"],
    },
    {
      id: "context:git",
      category: "context",
      label: "git:HEAD",
      displayLabel: labels.commitLabel,
      description: labels.commitDescription,
      value: "git:HEAD",
      markdown: "@git:HEAD",
      keywords: ["git", "commit", "HEAD", "log"],
    },
  ];
  if (labels.branchDiffLabel) {
    items.push({
      id: "context:branch-diff",
      category: "context",
      label: "diff:main",
      displayLabel: labels.branchDiffLabel,
      description: labels.branchDiffDescription ?? "",
      value: "diff:main",
      markdown: "@diff:main",
      keywords: ["branch", "diff", "compare", "main", "merge base"],
    });
  }
  if (labels.diagnosticsLabel) {
    items.push({
      id: "context:diagnostics",
      category: "context",
      label: "diagnostics",
      displayLabel: labels.diagnosticsLabel,
      description: labels.diagnosticsDescription ?? "",
      value: "diagnostics",
      markdown: "@diagnostics",
      keywords: ["diagnostics", "errors", "warnings", "problems", "lint"],
    });
  }
  if (labels.symbolsLabel) {
    items.push({
      id: "context:symbols",
      category: "context",
      label: "symbols:",
      displayLabel: labels.symbolsLabel,
      description: labels.symbolsDescription ?? "",
      value: "symbols:",
      markdown: "@symbols:",
      keywords: ["symbols", "class", "function", "definition", "outline"],
    });
  }
  if (labels.ruleLabel) {
    items.push({
      id: "context:rule",
      category: "context",
      label: "rule:",
      displayLabel: labels.ruleLabel,
      description: labels.ruleDescription ?? "",
      value: "rule:",
      markdown: "@rule:",
      keywords: ["rule", "rules", "cursor", "instructions", "guideline"],
    });
  }
  for (const resource of resources) {
    const name = resource.title ?? resource.name ?? resource.uri;
    const label = `${resource.serverName}:${name}`;
    items.push({
      id: `resource:${resource.serverName}:${resource.uri}`,
      category: "context",
      label,
      description: resource.description
        ? `${labels.resourceDescription(resource.serverName)} · ${resource.description}`
        : labels.resourceDescription(resource.serverName),
      value: `${resource.serverName}:${resource.uri}`,
      markdown: buildMcpResourceMentionMarkdown(resource.serverName, name, resource.uri),
      keywords: [resource.serverName, resource.uri, name, ...(resource.mimeType ? [resource.mimeType] : [])],
    });
  }
  return items;
}

export function useContextMentionProvider(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  sessionId: string | null,
  query: string,
  enabled: boolean,
  labels: ContextMentionLabels & { emptyText: string; title: string },
): MentionCategoryResult {
  const resolution = useWorkspaceServicesResolution(workspacePath, undefined, workspaceIdentity);
  const agent = resolution.services.orvletAgentService;
  const rpcReady = resolution.rpcReady;
  const [resources, setResources] = useState<{ key: string; entries: OrvletMcpResourceEntry[] }>({
    key: "",
    entries: [],
  });
  const [loading, setLoading] = useState(false);
  const requestKey = `${workspaceIdentity?.trim() || workspacePath}|${sessionId ?? ""}`;

  useEffect(() => {
    if (!enabled || !sessionId || !rpcReady || !agent.listMcpResources) return;
    let cancelled = false;
    setLoading(true);
    agent
      .listMcpResources({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        sessionId,
      })
      .then((result) => {
        if (!cancelled) setResources({ key: requestKey, entries: result.resources });
      })
      .catch((error: unknown) => {
        // A session that is not live yet has no connections to list; the panel shows the rest.
        logger.debug("[mentions] MCP resources could not be listed", error);
        if (!cancelled) setResources({ key: requestKey, entries: [] });
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [agent, enabled, requestKey, rpcReady, sessionId, workspaceIdentity, workspacePath]);

  const { diffLabel, diffDescription, commitLabel, commitDescription, resourceDescription } = labels;
  const allItems = useMemo(
    () =>
      buildContextMentionItems(resources.key === requestKey ? resources.entries : [], {
        diffLabel,
        diffDescription,
        commitLabel,
        commitDescription,
        resourceDescription,
      }),
    [commitDescription, commitLabel, diffDescription, diffLabel, requestKey, resourceDescription, resources],
  );
  const items = useMemo(
    () => filterMentionItemsWithOptions(allItems, query, { requireQuery: false }),
    [allItems, query],
  );
  return {
    items: enabled ? items : [],
    loading: enabled && loading,
    error: null,
    emptyText: labels.emptyText,
    title: labels.title,
  };
}
