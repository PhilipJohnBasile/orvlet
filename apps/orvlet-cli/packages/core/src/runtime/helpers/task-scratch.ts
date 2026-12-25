// This task's scratch folder (specs/task-scratch.md): `<data root>/task-scratch/v1/<workspaceHash>/<taskKey>`,
// with the Host's keys, so the folder the agent writes is the one the Host lists and keeps out of
// outputs and review. Main tasks only: child sessions, side chats and temporary chats have none.
import { mkdir } from "node:fs/promises";
import { isAbsolute, relative, resolve } from "node:path";
import { taskScratchDirectory } from "@orvlet/shared/task-scratch-node";

const CHILD_TASK_TYPES = new Set(["workflow_child", "subagent_child", "nested_workflow_child", "selection_side_chat"]);

export function resolveRuntimeTaskScratchDirectory(runtime: {
  workspaceRoot: string;
  sessionId: { toString(): string } | string;
  config: {
    taskScratchRoot?: string;
    ephemeral?: boolean;
    taskType?: string;
    workspaceIdentity?: { toString(): string } | string;
  };
}): string | undefined {
  const root = runtime.config.taskScratchRoot?.trim();
  if (!root || runtime.config.ephemeral || CHILD_TASK_TYPES.has(runtime.config.taskType ?? "interactive")) return undefined;
  const workspaceKey = runtime.config.workspaceIdentity?.toString().trim() || runtime.workspaceRoot;
  const sessionId = String(runtime.sessionId);
  if (!workspaceKey || !sessionId) return undefined;
  return taskScratchDirectory(root, workspaceKey, sessionId);
}

/** Creates the folder (mode 0700); never throws: without it the task simply has no scratch folder. */
export async function ensureRuntimeTaskScratchDirectory(directory: string | undefined): Promise<string | undefined> {
  if (!directory) return undefined;
  try {
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return directory;
  } catch {
    return undefined;
  }
}

type ExternalDirectoryExemptions = { readonly readWrite: readonly string[]; readonly readOnly: readonly string[] };

/**
 * The outside-the-project exemptions with this task's scratch folder writable (specs/task-scratch.md,
 * "Write permission"), read on each check because the workspace root settles when the context is built.
 */
export function withTaskScratchExemption(
  base: ExternalDirectoryExemptions,
  scratchDirectory: () => string | undefined,
): ExternalDirectoryExemptions {
  return {
    get readWrite() {
      const directory = scratchDirectory();
      return directory ? [...base.readWrite, directory] : base.readWrite;
    },
    get readOnly() {
      return base.readOnly;
    },
  };
}

/** Whether `filePath` lies inside this task's scratch folder (lexical; Orvlet creates the folder). */
export function isInsideTaskScratchDirectory(filePath: string, scratchDirectory: string | undefined): boolean {
  if (!scratchDirectory || !filePath) return false;
  const rel = relative(resolve(scratchDirectory), resolve(filePath));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Adds this task's own attachment folders (pasted and attached images, PDFs and videos, row 2772) to
 * the read-only outside-the-project exemptions, so the agent can Read a saved attachment without an
 * ask. Only that session's folders are added; writes and every other outside path still ask.
 */
export function withTaskAttachmentExemption(
  base: ExternalDirectoryExemptions,
  attachmentDirectories: () => readonly string[],
): ExternalDirectoryExemptions {
  return {
    get readWrite() {
      return base.readWrite;
    },
    get readOnly() {
      const directories = attachmentDirectories();
      return directories.length > 0 ? [...base.readOnly, ...directories] : base.readOnly;
    },
  };
}
