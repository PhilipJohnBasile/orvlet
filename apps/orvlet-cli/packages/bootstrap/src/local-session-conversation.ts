// Reads a local task's visible conversation for `orvlet env run --from-session / --continue`
// (specs/cloud-runner-sessions.md). Opens the session store like `orvlet execpolicy`; never writes a
// message and never starts a model.

import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { createConfig } from "@orvlet/adapters/config";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import type { SessionId, SessionInfo, SessionStorePort } from "@orvlet/contracts";
import { modelVisibleMessages } from "@orvlet/shared";
import { getSessionDbPath } from "./app/session-store.js";
import { projectIdFromDirectory } from "./app/paths.js";
import { projectSessionTranscript, type SessionTranscriptMessage } from "./session-transcript.js";

export interface LocalSessionConversation {
  sessionId: string;
  title: string;
  directory: string;
  messages: SessionTranscriptMessage[];
}

const CONVERSATION_TASK_TYPES = ["interactive", "fork"] as const;

/**
 * The conversation of `sessionId`, or of the most recently updated task of `workingDirectory` when
 * `latest` is set. Null when the store or the task does not exist.
 */
export async function readLocalSessionConversation(options: {
  workingDirectory: string;
  env?: Record<string, string | undefined>;
  sessionId?: string;
  latest?: boolean;
  /** An existing store (tests, a host that owns one); otherwise the local store is opened. */
  sessionStore?: Pick<SessionStorePort, "getSession" | "listSessions" | "messages">;
}): Promise<LocalSessionConversation | null> {
  const workingDirectory = resolve(options.workingDirectory);
  if (options.sessionStore) return readConversation(options.sessionStore, workingDirectory, options);
  const configResult = createConfig({ env: options.env, workingDirectory });
  const dbPath = getSessionDbPath(configResult, workingDirectory);
  try {
    await access(dbPath);
  } catch {
    return null;
  }
  const store = openStartupSqliteSessionStore({ dbPath, readOnly: true });
  try {
    return await readConversation(store, workingDirectory, options);
  } finally {
    store.close();
  }
}

async function readConversation(
  store: Pick<SessionStorePort, "getSession" | "listSessions" | "messages">,
  workingDirectory: string,
  options: { sessionId?: string; latest?: boolean },
): Promise<LocalSessionConversation | null> {
  let session: SessionInfo | null = null;
  if (options.sessionId) {
    session = await store.getSession(options.sessionId as SessionId);
  } else if (options.latest) {
    const sessions = await store.listSessions({
      projectID: projectIdFromDirectory(workingDirectory),
      roots: true,
      taskTypes: [...CONVERSATION_TASK_TYPES],
    });
    session = [...sessions].sort((left, right) => right.time.updated - left.time.updated)[0] ?? null;
  }
  if (!session) return null;
  // The file becomes model input on the runner: private `!!` rows and shell-only carrier rows
  // never leave this Mac (specs/composer-context-references.md, "Private shell messages").
  const messages = projectSessionTranscript(modelVisibleMessages(await store.messages({ sessionID: session.id })));
  return { sessionId: session.id, title: session.title, directory: session.directory, messages };
}
