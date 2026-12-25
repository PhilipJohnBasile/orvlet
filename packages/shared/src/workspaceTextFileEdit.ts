/**
 * Editing files in the Files pane (specs/file-editor.md): the contract between the renderer and the
 * Host that owns the workspace. Pure types and constants.
 */

/** Largest file the editor opens or saves, in UTF-8 bytes. */
export const WORKSPACE_TEXT_FILE_EDIT_MAX_BYTES = 2 * 1024 * 1024;

export interface WorkspaceTextFileVersion {
  /** SHA-256 of the file's bytes, lowercase hex. The save precondition. */
  sha256: string;
  size: number;
  mtimeMs: number;
}

export interface WorkspaceTextFileRequest {
  workspaceRoot: string;
  path: string;
}

export type ReadWorkspaceTextFileResult =
  | { status: "ok"; path: string; content: string; version: WorkspaceTextFileVersion }
  | { status: "missing"; message: string }
  | { status: "binary"; message: string }
  | { status: "too-large"; message: string; size: number; limit: number }
  | { status: "refused"; message: string };

export interface WriteWorkspaceTextFileRequest extends WorkspaceTextFileRequest {
  content: string;
  /** SHA-256 of the version the draft is based on. */
  expectedSha256: string;
  /** Sent only after the user chose Overwrite in the conflict prompt. */
  overwrite?: boolean;
  /**
   * Create the file (and its folders) inside the workspace when it does not exist yet. A missing
   * file with `create` absent is still a conflict, exactly like a deleted file.
   */
  create?: boolean;
}

export type WriteWorkspaceTextFileResult =
  | { status: "saved"; version: WorkspaceTextFileVersion }
  | {
      status: "conflict";
      /** The file on disk; null when it was deleted. `content` is absent when it is binary or too large. */
      current: { version: WorkspaceTextFileVersion; content?: string } | null;
    }
  | { status: "refused"; message: string };

/**
 * One shared undo/redo step over saved versions (specs/file-editor.md, "Shared undo history and
 * export"). `expectedSha256` names the current bytes the caller read; a file changed since then
 * conflicts and nothing is written, exactly like a save.
 */
export interface UndoWorkspaceTextFileRequest extends WorkspaceTextFileRequest {
  expectedSha256: string;
}

export type UndoWorkspaceTextFileResult =
  | { status: "saved"; version: WorkspaceTextFileVersion }
  | { status: "nothing"; message: string }
  | {
      status: "conflict";
      /** The file on disk; null when it was deleted. `content` is absent when it is binary or too large. */
      current: { version: WorkspaceTextFileVersion; content?: string } | null;
    }
  | { status: "refused"; message: string };

/**
 * Deletes one workspace file (specs/file-editor.md, "Guarded delete"). The file must still hash to
 * `expectedSha256`; symbolic links, directories and paths outside the workspace are refused.
 */
export interface DeleteWorkspaceTextFileRequest extends WorkspaceTextFileRequest {
  expectedSha256: string;
}

export type DeleteWorkspaceTextFileResult =
  | { status: "deleted" }
  | { status: "conflict"; message: string }
  | { status: "refused"; message: string };

/**
 * Copies a workspace text file to another workspace path with overwrite protection: the source
 * must still hash to `expectedSha256` and the target must still be as observed (`null`: absent).
 */
export interface ExportWorkspaceTextFileRequest extends WorkspaceTextFileRequest {
  targetPath: string;
  /** SHA-256 of the source version to export. */
  expectedSha256: string;
  /** SHA-256 of the target as observed, or null when the target did not exist. */
  expectedTargetSha256: string | null;
}

export type ExportWorkspaceTextFileResult =
  | { status: "exported"; version: WorkspaceTextFileVersion }
  | { status: "conflict"; conflictOn: "source" | "target"; message: string }
  | { status: "refused"; message: string };
