// Store operations behind the CLI task commands (specs/cli-task-commands.md): usage analytics, the
// archive flag, importing a task bundle as a new session and the /worktree summary digest. Each
// function opens the agent session store like `listOrvletSessions` (or uses the one it is given)
// and closes what it opened.
import { createCursorImportProvenance } from "./cursor-import-provenance.js";
import { createConfig } from "@orvlet/adapters/config";
import { openStartupSqliteSessionStore } from "@orvlet/adapters/storage";
import {
  createMessageId,
  createPartId,
  createSessionId,
  createTraceId,
  type AppUsageQueryResult,
  type SessionId,
  type SessionInfo,
  type SessionStorePort,
  type TaskImportCommitBundle,
  type MessageInfo,
  type UsageStorePort,
} from "@orvlet/contracts";
import { markMemorySourcesDeleted, readModelVisibleMessages } from "@orvlet/core";
import { createNodeFileSystemAdapter } from "@orvlet/adapters/fs";
import { removeSessionFiles, resolveTemporarySessionStorageRoot } from "./orvlet-protocol/temporary-sessions.js";
import {
  appUsageSnapshotSchema,
  buildTaskContinuationDigest,
  type AppUsageRange,
  type AppUsageSnapshot,
  type OrvletMessageWithParts,
} from "@orvlet/shared";
import { parseTaskBundle } from "@orvlet/shared/task-bundle";
import { taskBundleToImportMessages } from "@orvlet/shared/task-bundle-import";
import { projectIdFromDirectory } from "./app/paths.js";
import { getSessionDbPath, isClosableSessionStore, openExistingReadOnlySessionStore } from "./app/session-store.js";
import { buildAppUsageSnapshot, resolveTzOffsetMs } from "./orvlet-protocol/usage-stats-builder.js";
import { deleteWithCheckpointRefs } from "./orvlet-protocol/git-step-checkpoint-files.js";

export interface StoreOptions {
  env?: NodeJS.ProcessEnv;
  sessionStore?: SessionStorePort;
}

export async function withStore<T>(options: StoreOptions, run: (store: SessionStorePort) => Promise<T>): Promise<T> {
  const owns = options.sessionStore === undefined;
  const store =
    options.sessionStore ??
    openStartupSqliteSessionStore({ dbPath: getSessionDbPath(createConfig({ env: options.env })) });
  try {
    return await run(store);
  } finally {
    if (owns && isClosableSessionStore(store)) store.close();
  }
}

const USAGE_RANGE_DAYS: Record<string, number> = { "7d": 7, "30d": 30 };
const EMPTY_USAGE: AppUsageQueryResult = {
  totals: {
    totalTokens: 0, inputTokens: 0, outputTokens: 0, reasoningTokens: 0,
    cacheCreationTokens: 0, cacheReadTokens: 0, modelRequestCount: 0, modelErrorCount: 0,
    avgTimeToFirstTokenMs: null, costUsd: null, unpricedTokens: 0,
  },
  turnTotals: { totalSessions: 0, totalTurns: 0, avgTurnDurationMs: null, longestSessionMs: 0 },
  toolTotals: { toolCallCount: 0, toolErrorCount: 0 },
  models: [], projects: [], tools: [], topTasks: [], days: [], dayModels: [],
};

async function withInspectionStore<T>(
  options: StoreOptions,
  run: (store: SessionStorePort) => Promise<T>,
  empty: T,
): Promise<T> {
  if (options.sessionStore) return await run(options.sessionStore);
  const store = await openExistingReadOnlySessionStore(getSessionDbPath(createConfig({ env: options.env })));
  if (!store) return empty;
  try {
    return await run(store);
  } finally {
    store.close();
  }
}

/** `/usage`: the same snapshot as `v4/usage/stats`, validated before it leaves bootstrap. */
export async function readOrvletUsageStats(
  options: StoreOptions & { range: AppUsageRange; timeZone?: string; now?: number },
): Promise<AppUsageSnapshot> {
  const until = options.now ?? Date.now();
  const timeZone = options.timeZone ?? "UTC";
  const tzOffsetMs = resolveTzOffsetMs(timeZone, until);
  const since = options.range === "all" ? 0 : until - (USAGE_RANGE_DAYS[options.range] ?? 30) * 86_400_000;
  const result = await withInspectionStore(options, async (store) => {
    const usageStore = store as Partial<UsageStorePort>;
    if (!usageStore.queryAppUsage) throw new Error("This session store does not record usage.");
    return await usageStore.queryAppUsage({ since, until, tzOffsetMs });
  }, EMPTY_USAGE);
  return appUsageSnapshotSchema.parse(
    buildAppUsageSnapshot(result, { range: options.range, timeZone, tzOffsetMs, generatedAt: until, since, until }),
  );
}

export async function readOrvletSession(options: StoreOptions & { sessionId: string }): Promise<SessionInfo | null> {
  return await withInspectionStore(options, (store) => Promise.resolve(store.getSession(options.sessionId as SessionId)), null);
}

/**
 * `orvlet runner move` safe point (specs/task-host-move.md): the ids of other live processes that hold
 * the task or one of its child sessions open, read without loading or claiming the task.
 */
export async function readOrvletSessionLiveOwners(options: StoreOptions & { sessionId: string }): Promise<number[]> {
  return await withInspectionStore(options, async (store) => {
    if (!store.liveSessionOwners) throw new Error("This session store cannot tell which processes have a task open.");
    return await store.liveSessionOwners(options.sessionId as SessionId);
  }, []);
}

/** `/tasks archive|unarchive`: the agent store's archive flag (`time.archived`). */
export async function setOrvletSessionArchived(
  options: StoreOptions & { sessionId: string; archived: boolean; now?: number },
): Promise<SessionInfo> {
  return await withStore(options, async (store) => {
    const session = await store.getSession(options.sessionId as SessionId);
    if (!session) throw new Error(`No task with the id ${options.sessionId}.`);
    if (session.workspaceID?.trim()) throw new Error("Change this task in the window that owns its workspace.");
    return await store.updateSession({
      id: session.id,
      timeArchived: options.archived ? (options.now ?? Date.now()) : null,
    });
  });
}

export interface ImportOrvletTaskBundleResult {
  sessionId: string;
  title: string;
  messageCount: number;
}

/**
 * `/import`: validates the bundle again and writes it as a new session of `directory` with no
 * workspace identity (a local workspace). Nothing runs; resuming the session opens the record.
 */
export async function importOrvletTaskBundle(
  options: StoreOptions & { directory: string; bundle: unknown; fileName: string; version?: string; now?: Date; cursorSource?: { composerId: string; owner: string } },
): Promise<ImportOrvletTaskBundleResult> {
  const parsed = parseTaskBundle(options.bundle);
  if (!parsed.ok) throw new Error(`The task bundle is not valid: ${parsed.error}`);
  const importedAt = options.now ?? new Date();
  const converted = taskBundleToImportMessages(parsed.bundle, { fileName: options.fileName, importedAt });
  return await withStore(options, async (store) => {
    if (!store.commitTaskImportBundle) throw new Error("This session store cannot import tasks atomically.");
    const sessionId = createSessionId();
    const base = importedAt.getTime() - converted.messages.length - 1;
    const session: TaskImportCommitBundle["session"] = {
      id: sessionId,
      projectID: projectIdFromDirectory(options.directory),
      traceID: createTraceId(),
      slug: `imported-${sessionId.slice(-12).toLowerCase()}`,
      directory: options.directory,
      path: options.directory,
      title: converted.title,
      titleSource: "custom",
      version: options.version ?? "0.0.0",
      time: { created: base, updated: importedAt.getTime() },
    };
    const messages: TaskImportCommitBundle["messages"] = [];
    let lastUser = createMessageId(`${sessionId}_import_parent`);
    for (const [index, message] of converted.messages.entries()) {
      const at = base + index + 1;
      const messageId = createMessageId(`${sessionId}_import_${index}`);
      let info: MessageInfo;
      if (message.role === "user") {
        lastUser = messageId;
        info = {
          id: messageId,
          sessionID: sessionId,
          role: "user",
          time: { created: at },
          agent: "orvlet-agent",
          metadata: { migrationSource: "taskBundle" },
        };
      } else {
        info = {
          id: messageId,
          sessionID: sessionId,
          role: "assistant",
          time: { created: at, completed: at },
          parentID: lastUser,
          mode: "build",
          agent: "orvlet-agent",
          path: { cwd: options.directory, root: options.directory },
          cost: 0,
          tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
          finish: "stop",
          metadata: { migrationSource: "taskBundle" },
        };
      }
      messages.push({ info, parts: [{
        id: createPartId(`${sessionId}_import_${index}_text`),
        sessionID: sessionId,
        messageID: messageId,
        type: "text",
        text: message.content,
        time: { start: at, end: at },
        metadata: { migrationSource: "taskBundle" },
      }] });
    }
    if (options.cursorSource) {
      messages[0]!.info.metadata = { ...messages[0]!.info.metadata,
        cursorImport: createCursorImportProvenance(options.cursorSource, options.directory, parsed.bundle) };
    }
    await store.commitTaskImportBundle({ session, messages });
    return { sessionId, title: converted.title, messageCount: converted.messages.length };
  });
}

/**
 * `/worktree`: the text digest the continuation summary reads. Only model-visible messages are read
 * (private `!!` rows and shell-carrier rows removed), and the digest filters them again.
 */
export async function readOrvletContinuationDigest(
  options: StoreOptions & { sessionId: string },
): Promise<{ title: string; digest: string }> {
  return await withInspectionStore(options, async (store) => {
    const session = await store.getSession(options.sessionId as SessionId);
    const messages = await readModelVisibleMessages(store, options.sessionId as SessionId);
    return {
      title: session?.title ?? "",
      digest: buildTaskContinuationDigest(messages as unknown as OrvletMessageWithParts[]),
    };
  }, { title: "", digest: buildTaskContinuationDigest([]) });
}

/** Explicit dashboard deletion; the store owns identity, writer and stale-write admission. */
export async function deleteOrvletSession(
  options: StoreOptions & { sessionId: string },
): Promise<{ sessionIds: string[] }> {
  return await withStore(options, async (store) => {
    if (!store.deleteOwnedSessionTree) throw new Error("This session store cannot admit task deletion safely.");
    const session = await store.getSession(options.sessionId as SessionId);
    // This process opened nothing but the read above; every other live owner still refuses.
    const deleted = await deleteWithCheckpointRefs(store, options.sessionId, () =>
      store.deleteOwnedSessionTree!(options.sessionId as SessionId, {}));
    // What the task kept beside the database goes with it (specs/task-history-deletion.md).
    await removeSessionFiles(resolveTemporarySessionStorageRoot(options.env ?? process.env), deleted.sessionIds, deleted);
    // Deleted tasks are deleted memory sources (specs/memory-review-corrections.md): memories derived
    // only from them are hidden for review. The deletion itself is already done and stays done.
    if (session?.directory && deleted.sessionIds.length > 0) {
      await markMemorySourcesDeleted({
        fileSystem: createNodeFileSystemAdapter(),
        cliStorageRoot: resolveTemporarySessionStorageRoot(options.env ?? process.env),
        workspacePath: session.directory,
        taskIds: deleted.sessionIds,
      }).catch(() => undefined);
    }
    return { sessionIds: deleted.sessionIds };
  });
}
