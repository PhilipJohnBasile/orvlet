// Pure lexical checks for tool-managed workflow draft destinations.
// This is the sole draft-write preapproval gate. Keeping it separate makes all
// cases testable, including Windows drive and separator semantics. Do not add
// realpath/stat or any filesystem reads: an I/O failure must never grant access.

import nodePath from "node:path";

import { WORKFLOW_DRAFTS_DIR } from "@orvlet/contracts";

/** The required node:path surface; tests inject win32/posix to exercise platform semantics. */
interface WorkflowDraftPathModule {
  isAbsolute: (path: string) => boolean;
  relative: (from: string, to: string) => string;
  resolve: (...paths: string[]) => string;
}

interface WorkflowDraftPathInput {
  /** Target from tool input; relative paths are resolved against workingDirectory. */
  filePath: string;
  /** Session working directory. An empty value cannot qualify for preapproval. */
  workingDirectory: string;
  /** Defaults to the current platform's node:path implementation. */
  pathModule?: WorkflowDraftPathModule;
}

/**
 * Only Edit and Write have a single file_path whose destination can be checked.
 * ApplyPatch also uses edit permission, but its patch_text can modify many files
 * and must not receive this single-path exemption.
 */
const WORKFLOW_DRAFT_PREAPPROVED_TOOL_NAMES = new Set(["Edit", "Write"]);

interface WorkflowDraftWriteInput {
  toolName: string;
  /** Unvalidated tool input; this gate reads only file_path. */
  input: unknown;
  /** Missing workingDirectory means confirmation is still required. */
  workingDirectory?: string;
  pathModule?: WorkflowDraftPathModule;
}

/**
 * Decide whether this call writes a tool-managed draft and may skip confirmation.
 * Draft files live in an ignored, tool-managed directory, not ordinary project
 * source. This authorizes a draft write, not execution: CreateWorkflow separately
 * declares alwaysAsk and presents the submitted script for approval regardless
 * of how the draft was edited. Without workingDirectory, fail closed because the
 * destination cannot be identified. No filesystem permissions are changed here.
 */
export function isPreapprovedWorkflowDraftWrite(input: WorkflowDraftWriteInput): boolean {
  if (!WORKFLOW_DRAFT_PREAPPROVED_TOOL_NAMES.has(input.toolName)) return false;
  if (typeof input.workingDirectory !== "string") return false;
  if (!input.input || typeof input.input !== "object") return false;
  const filePath = (input.input as Record<string, unknown>).file_path;
  if (typeof filePath !== "string") return false;
  return isWorkflowDraftPath({
    filePath,
    pathModule: input.pathModule,
    workingDirectory: input.workingDirectory,
  });
}

/** Is filePath inside workingDirectory/.orvlet/workflow-drafts, not the directory itself? */
function isWorkflowDraftPath(input: WorkflowDraftPathInput): boolean {
  const path = input.pathModule ?? nodePath;
  // A known working directory and nonempty destination are prerequisites; fail closed.
  if (input.workingDirectory.length === 0 || input.filePath.length === 0) return false;

  const draftsDir = path.resolve(input.workingDirectory, WORKFLOW_DRAFTS_DIR);
  const resolved = path.resolve(input.workingDirectory, input.filePath);
  const relativePath = path.relative(draftsDir, resolved);

  // All conditions matter: nonempty excludes the directory itself, nonabsolute
  // excludes cross-drive paths on Windows, and the parent prefix rejects escape.
  // A sibling such as workflow-drafts-other produces ../workflow-drafts-other,
  // so a shared string prefix never qualifies as containment.
  return (
    relativePath.length > 0 && !path.isAbsolute(relativePath) && !relativePath.startsWith("..")
  );
}
