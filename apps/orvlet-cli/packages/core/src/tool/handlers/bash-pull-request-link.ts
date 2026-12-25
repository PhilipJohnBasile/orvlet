// Records the pull request a task created with `gh pr create` as a session entry
// (specs/session-pull-request-links.md), so "resume the session that created this pull request" can
// find it. Best effort: a failure here never changes the command's result.
import { detectCreatedPullRequest, SESSION_ENTRY_PULL_REQUEST_LINK } from "@orvlet/shared/pull-request-reference";
import type { SessionId } from "@orvlet/contracts";
import type { ToolExecutionContext } from "../types.js";

const MAX_PARENT_HOPS = 6;

/** The root session of a subagent chain: the session a person can resume. */
async function rootSessionId(context: ToolExecutionContext, sessionId: SessionId): Promise<SessionId> {
  let current = sessionId;
  for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
    const info = await context.sessionStore?.getSession(current);
    if (!info?.parentID) return current;
    current = info.parentID;
  }
  return current;
}

export async function recordCreatedPullRequest(
  context: ToolExecutionContext,
  command: string,
  output: string,
): Promise<void> {
  const store = context.sessionStore;
  if (!store?.saveSessionEntry || !context.sessionId) return;
  const link = detectCreatedPullRequest(command, output);
  if (!link) return;
  const sessionID = await rootSessionId(context, context.sessionId as SessionId);
  const now = Date.now();
  await store.saveSessionEntry({
    id: `pr-link:${sessionID}:${link.host}/${link.owner}/${link.repo}#${link.number}`,
    sessionID,
    type: SESSION_ENTRY_PULL_REQUEST_LINK,
    touchSession: false,
    time: { created: now, updated: now },
    data: { ...link, source: "gh pr create" },
  });
}
