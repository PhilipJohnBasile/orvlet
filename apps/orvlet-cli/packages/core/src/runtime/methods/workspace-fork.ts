import { relative, isAbsolute, sep } from "node:path";
import { isFileSystemPortError } from "@orvlet/contracts";
import { resolveCheckpointFilePath } from "./file-rewind.js";
import {
  CoreErrorType,
  createCoreError,
  parseWorkspaceCheckpointArtifact,
} from "../deps.js";
import type {
  MessageId,
  SessionId,
  TraceContext,
  WorkspaceCheckpointArtifact,
} from "../deps.js";
import {
  selectCheckpointsForMessages,
  formatWorkspaceForkAtMessageNoticeBody,
  throwIfTurnAborted,
} from "../helpers/index.js";
import {
  buildForkHistoryMessages,
  commitAtomicConversationFork,
  resolveLegacyForkGoalBoundary,
  forkConversationFromMessage,
  forkSourceMessagesForSession,
  resolveForkHistoryEndIndex,
} from "./session-fork.js";
import type { WorkspaceRewindRestoredFile, WorkspaceForkResult } from "../types.js";
import type { AgentRuntimeInternal } from "../internal.js";

export async function restoreWorkspaceCheckpointFiles(
  runtime: AgentRuntimeInternal,
  files: WorkspaceCheckpointArtifact["files"],
  traceContext: TraceContext,
  abortSignal?: AbortSignal,
): Promise<WorkspaceRewindRestoredFile[]> {
  if (!runtime.fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured", {
      recoverable: true,
    });
  }

  const restoredFiles: WorkspaceRewindRestoredFile[] = [];
  for (const file of files) {
    throwIfTurnAborted(abortSignal);
    if (!file.existedBefore || file.beforeContent === null) {
      await runtime.fileSystemPort.removeFile(
        {
          path: file.path,
          missingOk: true,
          trace: traceContext,
        },
        { signal: abortSignal },
      );
      restoredFiles.push({
        action: "delete",
        path: file.path,
      });
      continue;
    }

    const write = await runtime.fileSystemPort.writeTextFile(
      {
        path: file.path,
        content: file.beforeContent,
        createParents: true,
        atomic: true,
        trace: traceContext,
      },
      { signal: abortSignal },
    );
    restoredFiles.push({
      action: "restore",
      bytesWritten: write.bytesWritten,
      path: file.path,
    });
  }

  return restoredFiles;
}

export function prepareWorkspaceFork(runtime: AgentRuntimeInternal, files: WorkspaceCheckpointArtifact["files"], traceContext: TraceContext, abortSignal?: AbortSignal) {
  const journal: Array<{path: string; content: string | null}> = [];
  let restoredFiles: WorkspaceRewindRestoredFile[] = [];
  return {
    restoredFiles: () => restoredFiles,
    beforeCommit: async (admissionSignal?: AbortSignal) => {
      const signal = admissionSignal ? (abortSignal ? AbortSignal.any([abortSignal, admissionSignal]) : admissionSignal) : abortSignal;
      if (!runtime.fileSystemPort) throw new Error("File access is not available.");
      const prepared: Array<{file: WorkspaceCheckpointArtifact["files"][number]; content: string | null}> = [];
      for (const file of files) {
        throwIfTurnAborted(signal);
        const path = resolveCheckpointFilePath(runtime.workspaceRoot, file.path);
        const local = relative(runtime.workspaceRoot, path);
        if (local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) throw new Error("The fork checkpoint contains a file outside its workspace.");
        let content: string | null;
        try { content = (await runtime.fileSystemPort.readTextFile({path, trace: traceContext}, {signal})).content; }
        catch (error) { if (isFileSystemPortError(error) && error.code === "not_found") content = null; else throw error; }
        prepared.push({file: {...file, path}, content});
      }
      for (const item of prepared) {
        const changed = await restoreWorkspaceCheckpointFiles(runtime, [item.file], traceContext, signal);
        journal.push({path: item.file.path, content: item.content}); restoredFiles.push(...changed);
      }
    },
    rollbackPreparation: async () => {
      const failures: unknown[] = [];
      for (const prior of [...journal].reverse()) {
        try {
          if (prior.content === null) await runtime.fileSystemPort!.removeFile({path: prior.path, missingOk: true, trace: traceContext});
          else await runtime.fileSystemPort!.writeTextFile({path: prior.path, content: prior.content, atomic: true, createParents: true, trace: traceContext});
        } catch (error) { failures.push(error); }
      }
      if (failures.length) throw new AggregateError(failures, "The fork failed and some workspace files could not be put back.");
      restoredFiles = [];
    },
  };
}

export async function forkWorkspaceAtMessage(
  this: AgentRuntimeInternal,
  options: {
    abortSignal?: AbortSignal;
    forkedSessionId?: SessionId;
    sourceCommandId?: string;
    targetMessageId: MessageId;
    traceContext: TraceContext;
  },
): Promise<WorkspaceForkResult> {
  if (!options.sourceCommandId) throw new Error("Fork requires the exact admitted source command identity.");
  if (!this.sessionStore) {
    throw createCoreError(CoreErrorType.ConfigurationError, "Fork requires a session adapter.", {
      context: {
        hasSessionStore: false,
      },
      recoverable: true,
    });
  }

  const parentSession = await this.sessionStore.getSession(this.sessionId);
  if (!parentSession) {
    throw createCoreError(CoreErrorType.SessionNotFound, `Session not found: ${this.sessionId}`, {
      context: {
        sessionId: this.sessionId,
      },
      recoverable: true,
    });
  }

  const parentMessages = await this.sessionStore.messages({ sessionID: this.sessionId });
  const forkSourceMessages = forkSourceMessagesForSession(parentMessages, parentSession);
  const targetIndex = forkSourceMessages.findIndex(
    (message) => message.info.id === options.targetMessageId,
  );
  if (targetIndex < 0) {
    throw createCoreError(
      CoreErrorType.InvalidStateTransition,
      `Fork target message not found in session store: ${options.targetMessageId}`,
      {
        context: {
          messageId: options.targetMessageId,
        },
        recoverable: true,
      },
    );
  }

  const forkHistoryEndIndex = resolveForkHistoryEndIndex(forkSourceMessages, targetIndex, true);
  const sessionEvents = await this.eventStore.getEvents(this.sessionId);
  // fork after the point checkpoint You need to get rid of the goal checkpoint It is a history that has been copied
  // The product must be retained; one checkpoint It may be hanged at the same time assistant / tool In the news, everything is in fate
  // The history of the predecessor is"fork before the point"Treatment, avoiding cross-border turn wrongly returned.
  const historyMessageIds = forkSourceMessages
    .slice(0, forkHistoryEndIndex)
    .map((message) => message.info.id);
  const historyCheckpointIds = new Set(
    selectCheckpointsForMessages(sessionEvents, historyMessageIds).map(
      (checkpoint) => checkpoint.checkpointId,
    ),
  );
  const laterMessageIds = forkSourceMessages
    .slice(forkHistoryEndIndex)
    .map((message) => message.info.id);
  const laterCheckpoints = selectCheckpointsForMessages(sessionEvents, laterMessageIds).filter(
    (checkpoint) => !historyCheckpointIds.has(checkpoint.checkpointId),
  );

  if (laterCheckpoints.length === 0) {
    // fork No file changes after the dot, workspace is already in place fork Point state: equal price pure dialogue fork, Not touching any documents.
    return await forkConversationFromMessage.call(this, {
      forkedSessionId: options.forkedSessionId,
      sourceCommandId: options.sourceCommandId,
      targetMessageId: options.targetMessageId,
      traceContext: options.traceContext,
    });
  }

  if (!this.artifactStore || !this.fileSystemPort) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Fork requires session, artifact, and file-system adapters.",
      {
        context: {
          hasArtifactStore: Boolean(this.artifactStore),
          hasFileSystemPort: Boolean(this.fileSystemPort),
          hasSessionStore: true,
        },
        recoverable: true,
      },
    );
  }

  // First read all the quick photos, then produce any side effects: any one artifact Lack of all fork The total failure,
  // Avoid writing to half stops either fork The point is not the middle of the current state.
  const artifacts: WorkspaceCheckpointArtifact[] = [];
  for (const checkpoint of laterCheckpoints) {
    throwIfTurnAborted(options.abortSignal);
    const read = await this.artifactStore.readToolResultArtifact(
      {
        uri: checkpoint.snapshotRef,
        trace: options.traceContext,
      },
      { signal: options.abortSignal },
    );
    artifacts.push(parseWorkspaceCheckpointArtifact(JSON.parse(read.content)));
  }

  // The document is fork The moment state = fork The first change recorded after before the state;
  // When the same file is changed several times, only the first file is applied, and the latter is covered by it.
  const earliestFileByPath = new Map<string, WorkspaceCheckpointArtifact["files"][number]>();
  for (const artifact of artifacts) {
    for (const file of artifact.files) {
      if (!earliestFileByPath.has(file.path)) {
        earliestFileByPath.set(file.path, file);
      }
    }
  }

  const forkHistoryMessages = buildForkHistoryMessages(parentMessages, forkSourceMessages, targetIndex, forkHistoryEndIndex);
  const preparation = prepareWorkspaceFork(this, Array.from(earliestFileByPath.values()), options.traceContext, options.abortSignal);
  const result = await commitAtomicConversationFork(this, {
    forkedSessionId: options.forkedSessionId, sourceCommandId: options.sourceCommandId,
    parentSession, messages: forkHistoryMessages, targetMessageId: options.targetMessageId,
    goalBoundary: await resolveLegacyForkGoalBoundary(this, forkHistoryMessages),
    traceContext: options.traceContext, beforeCommit: preparation.beforeCommit,
    rollbackPreparation: preparation.rollbackPreparation, restoredFileCount: () => preparation.restoredFiles().length,
    noticeText: () => formatWorkspaceForkAtMessageNoticeBody({parentSessionId: this.sessionId,
      restoredFiles: preparation.restoredFiles(), targetMessageId: options.targetMessageId, undoneCheckpointCount: laterCheckpoints.length}),
  });
  return {...result, restoredFiles: preparation.restoredFiles(), response: `${result.response} Restored ${preparation.restoredFiles().length} workspace files.`};
}
