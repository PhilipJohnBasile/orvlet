// The optional knowledge search behind the `search_knowledge` MCP tool (specs/mcp-server-mode.md,
// "Bridge methods"). A knowledge service registers one search function per window; until one is
// registered, the bridge reports `knowledgeSearch: false` and the tool is not offered.
import {
  formatKnowledgeLocation,
  type KnowledgeSearchResponse,
  type KnowledgeWorkspaceRef,
  type McpBridgeKnowledgeResult,
} from "@orvlet/shared";

export type McpBridgeKnowledgeSearch = (
  query: string,
  limit: number,
  signal: AbortSignal,
) => Promise<McpBridgeKnowledgeResult[]>;

let registered: McpBridgeKnowledgeSearch | null = null;

/** Registers the search; returns the function that removes it again. */
export function registerMcpBridgeKnowledgeSearch(search: McpBridgeKnowledgeSearch): () => void {
  registered = search;
  return () => {
    if (registered === search) registered = null;
  };
}

export function getMcpBridgeKnowledgeSearch(): McpBridgeKnowledgeSearch | null {
  return registered;
}

/** The part of `IKnowledgeService` the bridge search needs. */
export interface McpBridgeKnowledgeSource {
  searchForMcpBridge(request: {
    workspaces: KnowledgeWorkspaceRef[];
    query: string;
    limit?: number;
  }): Promise<KnowledgeSearchResponse>;
}

/** A project of this window: `endpointKey` is set for projects on a remote host. */
export interface McpBridgeKnowledgeProject {
  workspacePath: string;
  workspaceIdentity?: string;
  endpointKey?: string;
}

/**
 * Workspace refs of the window's projects on the local Host. Projects on a remote host are left out
 * here and remote identities again in the Host, so remote data never reaches the search and a
 * remote project never matches a local collection by path.
 */
export function localKnowledgeWorkspaces(projects: readonly McpBridgeKnowledgeProject[]): KnowledgeWorkspaceRef[] {
  const seen = new Set<string>();
  const refs: KnowledgeWorkspaceRef[] = [];
  for (const project of projects) {
    if (project.endpointKey || !project.workspacePath.trim()) continue;
    const identity = project.workspaceIdentity?.trim();
    const key = identity || project.workspacePath;
    if (seen.has(key)) continue;
    seen.add(key);
    refs.push({ workspacePath: project.workspacePath, ...(identity ? { workspaceIdentity: identity } : {}) });
  }
  return refs;
}

/** Bridge results with the KnowledgeSearch citation (`<path>, page P, lines A–B`). */
export function toMcpBridgeKnowledgeResults(response: KnowledgeSearchResponse): McpBridgeKnowledgeResult[] {
  return response.results.map((result) => ({
    title: (result.heading ? `${result.collectionName} › ${result.heading}` : result.collectionName).slice(0, 500),
    source: `${result.path}, ${formatKnowledgeLocation(result)}`.slice(0, 2_000),
    snippet: result.text.slice(0, 4_000),
    score: result.score,
  }));
}

/** The search a window registers: global collections plus those of its projects on the local Host. */
export function createMcpBridgeKnowledgeSearch(
  service: McpBridgeKnowledgeSource,
  projects: () => readonly McpBridgeKnowledgeProject[],
): McpBridgeKnowledgeSearch {
  return async (query, limit, signal) => {
    signal.throwIfAborted();
    const response = await service.searchForMcpBridge({ workspaces: localKnowledgeWorkspaces(projects()), query, limit });
    signal.throwIfAborted();
    return toMcpBridgeKnowledgeResults(response);
  };
}
