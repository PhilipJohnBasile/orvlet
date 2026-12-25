// ============================================================
// LspToolPort - the only surface core uses to reach language servers (specs/lsp.md)
// ============================================================

import type { LspSeverity } from "./lsp.js";

/** Servers are keyed by `workspaceIdentity?.trim() || workspaceRoot`; the root is the server root. */
export interface LspWorkspaceRef {
  workspaceRoot: string;
  workspaceIdentity?: string;
}

export interface LspOperationOptions {
  signal?: AbortSignal;
}

/** All positions in port results are 1-based; paths are absolute. */
export interface LspDiagnosticItem {
  path: string;
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
  severity: LspSeverity;
  message: string;
  source?: string;
  code?: string;
}

export interface LspLocationItem {
  path: string;
  line: number;
  character: number;
  endLine: number;
  endCharacter: number;
  /** The trimmed source line at `line`, when the file is readable. */
  lineText?: string;
}

export interface LspSymbolItem {
  name: string;
  kind: string;
  path: string;
  line: number;
  character: number;
  depth: number;
  detail?: string;
  containerName?: string;
}

/** One Edit tool call that applies part of a rename; `oldString` is unique in the current file. */
export interface LspEditProposal {
  path: string;
  oldString: string;
  newString: string;
}

export interface LspRenamePlan {
  proposals: LspEditProposal[];
  fileCount: number;
  editCount: number;
  /** Parts of the WorkspaceEdit Orvlet did not turn into Edit calls (file operations, outside files). */
  skipped: string[];
}

export interface LspCodeActionItem {
  /** 1-based number in the list. */
  index: number;
  title: string;
  kind?: string;
  preferred: boolean;
  /** The action carries (or can resolve) a WorkspaceEdit. */
  hasEdit: boolean;
  /** The action only runs a server command. */
  commandOnly: boolean;
}

export interface LspCodeActionList {
  actions: LspCodeActionItem[];
  /** With `apply`: the chosen action's edit as Edit proposals (never applied). */
  applied?: { index: number; title: string; plan: LspRenamePlan };
}

export interface LspDiagnosticsReport {
  items: LspDiagnosticItem[];
  /** False when the wait for a file's diagnostics ran out before the server reported. */
  complete: boolean;
}

export type LspResult<T> =
  | { status: "ok"; server: string; value: T }
  | { status: "no_server"; message: string }
  | { status: "unsupported"; server: string; message: string }
  | { status: "untrusted"; message: string }
  | { status: "failed"; server?: string; message: string };

export interface LspFileRequest {
  workspace: LspWorkspaceRef;
  filePath: string;
}

/** `line` and `character` are 1-based; `symbol` locates the column on `line` when `character` is absent. */
export interface LspPositionRequest extends LspFileRequest {
  line: number;
  character?: number;
  symbol?: string;
  occurrence?: number;
}

export interface LspToolPort {
  /** Name of the server that would handle the file, without starting it; undefined when none. */
  serverForFile(request: LspFileRequest): Promise<string | undefined>;
  fileDiagnostics(
    request: LspFileRequest & { timeoutMs: number },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspDiagnosticsReport>>;
  /** Diagnostics already reported by this workspace's running servers; starts nothing. */
  workspaceDiagnostics(workspace: LspWorkspaceRef): Promise<LspResult<LspDiagnosticsReport>>;
  definition(
    request: LspPositionRequest,
    options?: LspOperationOptions,
  ): Promise<LspResult<LspLocationItem[]>>;
  references(
    request: LspPositionRequest & { includeDeclaration: boolean },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspLocationItem[]>>;
  hover(
    request: LspPositionRequest,
    options?: LspOperationOptions,
  ): Promise<LspResult<{ contents: string } | null>>;
  documentSymbols(
    request: LspFileRequest,
    options?: LspOperationOptions,
  ): Promise<LspResult<LspSymbolItem[]>>;
  /** Uses the server for `filePath`, or every running server of the workspace when it is absent. */
  workspaceSymbols(
    request: { workspace: LspWorkspaceRef; filePath?: string; query: string },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspSymbolItem[]>>;
  /** Computes the rename as Edit proposals; never writes a file. */
  rename(
    request: LspPositionRequest & { newName: string },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspRenamePlan>>;
  /** Code actions for a position or range; with `apply`, the chosen action's edit as proposals. */
  codeActions?(
    request: LspPositionRequest & {
      endLine?: number;
      endCharacter?: number;
      kind?: "quickfix" | "refactor" | "source";
      apply?: number;
    },
    options?: LspOperationOptions,
  ): Promise<LspResult<LspCodeActionList>>;
  /** Whether Edit/Write results should carry a diagnostics summary for this workspace. */
  postEditDiagnosticsEnabled(workspace: LspWorkspaceRef): Promise<boolean>;
}
