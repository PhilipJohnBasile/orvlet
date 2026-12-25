import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { normalize, resolve } from "node:path";
import type { OrvletImportSessionsResult, OrvletTaskMeta } from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { buildImportedClaudeTaskFile } from "#src/session/claude-native/buildImportedClaudeTaskFile.js";
import type { ClaudeNativeImportedSessionSource } from "#src/session/claude-native/claudeNativeImportedSessionTypes.js";
import { claudeNativeSessionImportRepo } from "#src/session/claude-native/claudeNativeSessionImportRepo.js";
import { parseClaudeNativeSessionFile } from "#src/session/claude-native/claudeNativeSessionImportParser.js";
import {
  buildSearchableTextFromMessages,
  persistImportedClaudeTask,
  writeImportedClaudeTaskSnapshot,
} from "#src/session/claude-native/persistImportedClaudeTask.js";
import type { TaskIndexRepo } from "#src/session/taskIndexRepo.js";

const logger = createServiceLogger("claude-native-import");

function normalizePathForComparison(path: string): string {
  return normalize(resolve(path));
}

async function workspacePathExists(workspacePath: string): Promise<boolean> {
  try {
    await access(workspacePath, constants.F_OK);
    return true;
  } catch {
    return false;
  }
}

export async function importClaudeNativeSessions(params: {
  taskIndexRepo: TaskIndexRepo;
  workspacePath?: string;
  workspaceIdentity?: string;
  sessionIds: string[];
  createImportedSession?: (source: ClaudeNativeImportedSessionSource) => Promise<OrvletTaskMeta>;
  onTaskImported: (meta: OrvletTaskMeta) => void;
}): Promise<OrvletImportSessionsResult> {
  const normalizedSessionIds = [
    ...new Set(params.sessionIds.map((item) => item.trim()).filter(Boolean)),
  ];
  const result: OrvletImportSessionsResult = {
    imported: [],
    skipped: [],
    failed: [],
  };

  logger.info(
    undefined,
    `Begin to import Claude originally session workspaceFilter=${params.workspacePath ?? "all"} count=${normalizedSessionIds.length}`,
  );

  for (const sessionId of normalizedSessionIds) {
    let importedWorkspacePath: string | undefined;
    try {
      const candidate = await claudeNativeSessionImportRepo.findImportableSession({
        workspacePath: params.workspacePath,
        sessionId,
      });
      if (!candidate) {
        result.skipped.push({
          provider: "claude",
          sessionId,
          reason: "session_not_found_or_workspace_mismatch",
          ...(params.workspacePath ? { workspacePath: params.workspacePath } : {}),
        });
        continue;
      }

      importedWorkspacePath = candidate.workspacePath;
      if (!(await workspacePathExists(importedWorkspacePath))) {
        result.skipped.push({
          provider: "claude",
          sessionId,
          reason: "workspace_path_missing",
          workspacePath: importedWorkspacePath,
        });
        continue;
      }

      if (
        params.workspacePath &&
        normalizePathForComparison(importedWorkspacePath) !==
          normalizePathForComparison(params.workspacePath)
      ) {
        result.skipped.push({
          provider: "claude",
          sessionId,
          reason: "session_not_found_or_workspace_mismatch",
          workspacePath: importedWorkspacePath,
        });
        continue;
      }

      // Read in place. Only the projected transcript belongs in an Orvlet task.
      const importedSource = await parseClaudeNativeSessionFile({
        filePath: candidate.sourcePath,
        workspacePath: importedWorkspacePath,
        sessionId,
        sourcePath: candidate.sourcePath,
        fallbackCreatedAt: candidate.createdAt,
        fallbackUpdatedAt: candidate.updatedAt,
      });

      const targetWorkspaceIdentity = params.workspacePath ? params.workspaceIdentity : undefined;
      let meta: OrvletTaskMeta;
      if (params.createImportedSession) {
        meta = await params.createImportedSession(importedSource);
        const sessionFile = buildImportedClaudeTaskFile(importedSource, undefined, meta.taskId);
        await writeImportedClaudeTaskSnapshot({
          sessionFile: {
            ...sessionFile,
            meta: {
              ...sessionFile.meta,
              ...(targetWorkspaceIdentity ? { workspaceIdentity: targetWorkspaceIdentity } : {}),
            },
          },
        });
        meta = await params.taskIndexRepo.syncTaskMeta({
          meta: {
            ...meta,
            migrationSource: "claudeCode",
            workspaceIdentity: targetWorkspaceIdentity ?? meta.workspaceIdentity,
          },
          searchableText: buildSearchableTextFromMessages(sessionFile.messages),
          // Imported session is deleted/After the archive is re-introduced, and cannot inherit the old line hidden state,
          // Otherwise, the result is successful, but active The list does not track the corresponding session.
          archived: false,
          deleted: false,
        });
      } else {
        const sessionFile = buildImportedClaudeTaskFile(importedSource);
        meta = await persistImportedClaudeTask({
          taskIndexRepo: params.taskIndexRepo,
          sessionFile,
          workspaceIdentity: targetWorkspaceIdentity,
        });
      }
      params.onTaskImported(meta);

      result.imported.push({
        provider: "claude",
        sessionId,
        taskId: meta.taskId,
        workspacePath: meta.workspacePath,
      });
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      logger.warn(undefined, `Introduction Claude originally session failed session=${sessionId}`, error);
      result.failed.push({
        provider: "claude",
        sessionId,
        reason,
        ...(importedWorkspacePath ? { workspacePath: importedWorkspacePath } : {}),
      });
    }
  }

  logger.info(
    undefined,
    `Claude originally session The import is completed imported=${result.imported.length} skipped=${result.skipped.length} failed=${result.failed.length}`,
  );
  return result;
}
