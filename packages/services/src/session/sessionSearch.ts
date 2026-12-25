// Host side of SearchSessions (specs/session-search.md): maps the task index search to the
// protocol response. The workspace is the requesting runtime's own binding, resolved by the caller.
import {
  resolveWorkspaceKey,
  SESSION_SEARCH_MAX_LIMIT,
  type OrvletSessionSearchResponse,
  type OrvletWorkspaceRef,
} from "@orvlet/shared";
import type { SessionSearchEmbeddingPort, TaskIndexRepo } from "#src/session/taskIndexRepo.js";

const MAX_SNIPPETS_PER_RESULT = 4;

export function createSessionSearchHandler(
  resolveRepo: () => Pick<TaskIndexRepo, "searchSessions">,
  embedTexts?: SessionSearchEmbeddingPort,
): (request: {
  workspace: OrvletWorkspaceRef;
  query: string;
  limit: number;
  excludeSessionId: string;
}) => Promise<OrvletSessionSearchResponse> {
  return async (request) => {
    const result = await resolveRepo().searchSessions({
      workspaceKey: resolveWorkspaceKey(request.workspace),
      query: request.query,
      limit: Math.min(request.limit, SESSION_SEARCH_MAX_LIMIT),
      excludeTaskId: request.excludeSessionId,
      ...(embedTexts ? { embedTexts } : {}),
    });
    return {
      ok: true,
      match: result.match,
      total: result.total,
      results: result.items.map((item) => ({
        sessionId: item.taskId,
        title: item.title,
        createdAt: item.createdAt,
        updatedAt: item.updatedAt,
        archived: item.archived,
        snippets: item.snippets.slice(0, MAX_SNIPPETS_PER_RESULT),
      })),
    };
  };
}
