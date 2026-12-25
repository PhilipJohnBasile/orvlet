import { createConfig } from "@orvlet/adapters/config";
import type { SessionInfo, SessionStorePort } from "@orvlet/contracts";
import {
  pullRequestLinkMatches,
  pullRequestLinkSchema,
  SESSION_ENTRY_PULL_REQUEST_LINK,
  type PullRequestLink,
  type PullRequestReference,
} from "@orvlet/shared/pull-request-reference";
import type { ListOrvletSessionsOptions, ResolveLatestSessionOptions } from "./app/types.js";
import { getSessionDbPath, isClosableSessionStore, openExistingReadOnlySessionStore } from "./app/session-store.js";

export async function resolveLatestSession(
  options: ResolveLatestSessionOptions,
): Promise<SessionInfo | null> {
  const ownsStore = options.sessionStore === undefined;
  let sessionStore = options.sessionStore;
  if (!sessionStore) {
    const configResult = createConfig({ env: options.env });
    sessionStore = await openExistingReadOnlySessionStore(getSessionDbPath(configResult));
  }
  if (!sessionStore) return null;

  try {
    const sessions = await sessionStore.listSessions({
      directory: options.directory,
      limit: 1,
      roots: true,
    });
    return sessions[0] ?? null;
  } finally {
    if (ownsStore && isClosableSessionStore(sessionStore)) {
      sessionStore.close();
    }
  }
}

export async function listOrvletSessions(
  options: ListOrvletSessionsOptions = {},
): Promise<SessionInfo[]> {
  const ownsStore = options.sessionStore === undefined;
  let sessionStore = options.sessionStore;
  if (!sessionStore) {
    const configResult = createConfig({ env: options.env });
    sessionStore = await openExistingReadOnlySessionStore(getSessionDbPath(configResult));
  }
  if (!sessionStore) return [];

  try {
    return await sessionStore.listSessions({
      directory: options.directory,
      limit: options.limit ?? 50,
      roots: true,
      ...(options.includeArchived ? { includeArchived: true } : {}),
      ...(options.workspaceID !== undefined
        ? { workspaceID: options.workspaceID as import("@orvlet/contracts").WorkspaceId | null }
        : {}),
    });
  } finally {
    if (ownsStore && isClosableSessionStore(sessionStore)) {
      sessionStore.close();
    }
  }
}

export interface SessionPullRequestMatch {
  session: SessionInfo;
  link: PullRequestLink;
}

const MAX_LINK_SCAN_SESSIONS = 1000;

async function withSessionStore<T>(
  options: { sessionStore?: SessionStorePort; env?: NodeJS.ProcessEnv },
  empty: T,
  run: (store: SessionStorePort) => Promise<T>,
): Promise<T> {
  const ownsStore = options.sessionStore === undefined;
  let sessionStore = options.sessionStore;
  if (!sessionStore) {
    const configResult = createConfig({ env: options.env });
    sessionStore = await openExistingReadOnlySessionStore(getSessionDbPath(configResult));
  }
  if (!sessionStore) return empty;
  try {
    return await run(sessionStore);
  } finally {
    if (ownsStore && isClosableSessionStore(sessionStore)) sessionStore.close();
  }
}

async function linksOf(store: SessionStorePort, sessionID: SessionInfo["id"]): Promise<PullRequestLink[]> {
  if (!store.sessionEntries) return [];
  const entries = await store.sessionEntries({ sessionID, type: SESSION_ENTRY_PULL_REQUEST_LINK });
  const links: PullRequestLink[] = [];
  for (const entry of entries) {
    const parsed = pullRequestLinkSchema.safeParse(entry.data);
    if (parsed.success) links.push(parsed.data);
  }
  return links;
}

/**
 * The pull requests each listed session created (specs/session-pull-request-links.md). The resume
 * picker uses it so a pasted address or number finds the session by what it created.
 */
export async function listSessionPullRequestLinks(
  options: { sessionIds: readonly SessionInfo["id"][]; env?: NodeJS.ProcessEnv; sessionStore?: SessionStorePort },
): Promise<Map<string, PullRequestLink[]>> {
  return withSessionStore(options, new Map(), async (store) => {
    const result = new Map<string, PullRequestLink[]>();
    for (const id of options.sessionIds) {
      const links = await linksOf(store, id);
      if (links.length > 0) result.set(id, links);
    }
    return result;
  });
}

/**
 * The root sessions that created the referenced pull request, most recently updated first. A full
 * reference (address or `owner/repo#12`) matches that repository only; a number alone matches any
 * repository among the sessions of `directory` (all directories when none is given).
 */
export async function findSessionsForPullRequest(options: {
  reference: PullRequestReference;
  directory?: string;
  env?: NodeJS.ProcessEnv;
  sessionStore?: SessionStorePort;
}): Promise<SessionPullRequestMatch[]> {
  return withSessionStore<SessionPullRequestMatch[]>(options, [], async (store) => {
    const sessions = await store.listSessions({
      ...(options.directory ? { directory: options.directory } : {}),
      limit: MAX_LINK_SCAN_SESSIONS,
      roots: true,
      includeArchived: true,
    });
    const matches: SessionPullRequestMatch[] = [];
    for (const session of sessions) {
      const link = (await linksOf(store, session.id)).find((candidate) => pullRequestLinkMatches(candidate, options.reference));
      if (link) matches.push({ session, link });
    }
    return matches.sort((left, right) => right.session.time.updated - left.session.time.updated);
  });
}
