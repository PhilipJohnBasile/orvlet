import type {
  DeleteWorkspaceTextFileRequest,
  DeleteWorkspaceTextFileResult,
  ExportWorkspaceTextFileRequest,
  ExportWorkspaceTextFileResult,
  ReadWorkspaceTextFileResult,
  SelectionFilterOwner,
  SelectionFilterRequest,
  SelectionFilterResult,
  UndoWorkspaceTextFileRequest,
  UndoWorkspaceTextFileResult,
  WorkspaceTextFileRequest,
  WriteWorkspaceTextFileRequest,
  WriteWorkspaceTextFileResult,
  TexCompileRequest,
  TexCompileResult,
  WorkspaceFindRequest,
  WorkspaceFindResult,
  WorkspaceReplaceRequest,
  WorkspaceReplaceResult,
  WorkspaceUndoReplaceRequest,
  WorkspaceUndoReplaceResult,
  FileBinaryPreview,
  FileEntry,
  FileMediaPreview,
  FileStat,
  WorkspaceFileEntry,
  FileTextSlice,
} from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface WorkspaceFileSearchParams {
  rootPath: string;
  workspaceIdentity?: string;
  query: string;
  limit?: number;
  /** Temporary workaround: avoid touching the file index. */
  refresh?: boolean;
  /** Also match paths excluded by .orvletignore/.gitignore; secret guards still apply. Off by default. */
  includeIgnored?: boolean;
}

export interface IFileService {
  /** Host matches and returns candidate ranges to avoid the Renderer downloading the full file index. */
  searchWorkspaceFiles(params: WorkspaceFileSearchParams): Promise<WorkspaceFileEntry[]>;
  readdir(params: { path: string; includeHidden?: boolean }): Promise<FileEntry[]>;
  stat(params: { path: string }): Promise<FileStat>;
  checkFilesExist(params: { paths: string[] }): Promise<Array<{ path: string; exists: boolean }>>;
  resolvePath(params: { path: string }): Promise<string>;
  ensureConversationWorkspace(): Promise<{
    path: string;
    created: boolean;
    workspacePurpose: "conversation";
  }>;
  /** Turn a "No project" folder into a project in place (specs/turn-into-project.md); nothing moves. */
  promoteConversationWorkspace(params: { path: string }): Promise<{ path: string; alreadyPromoted: boolean }>;
  createDefaultWorkspace(): Promise<{ path: string }>;
  createScratchWorkspace(params: { name: string }): Promise<{ path: string }>;
  readTextFile(params: { path: string; offset?: number; length?: number }): Promise<FileTextSlice>;
  /**
   * `withinRoot` confines the read to that folder: both paths are resolved with symlinks followed,
   * and a file whose real path is outside the root is refused. Answer images pass the workspace
   * root (specs/intelligent-answers.md, "Image boards"); a file the user opened does not.
   */
  readMediaPreview(params: { path: string; maxBytes?: number; withinRoot?: string }): Promise<FileMediaPreview>;
  /**
   * A portion of the file's raw bytes read by default; larger binary files (such as PDFs) are loaded on request.
   * The return value must remain a top-level Uint8Array: RPC serialization only uses the binary fast path at the top level,
   * while embedded object fields degrade to JSON+base64. EOF returns a short array.
   */
  readFileRange(params: { path: string; offset: number; length: number }): Promise<Uint8Array>;
  readBinaryPreview(params: { path: string; maxBytes?: number }): Promise<FileBinaryPreview>;
  /**
   * workspaceFileEntriesPacked column package length (number of characters), matching listWorkspaceFilesRange,
   * and the caller takes this length (see fetchWorkspaceFileEntriesPacked).
   * Returns number: RPC Int fast path.
   */
  listWorkspaceFilesLength(params: { rootPath: string; includeIgnored?: boolean }): Promise<number>;
  /**
   * Return the packed line (workspaceFileEntriesCodec format, [offset, offset+length)).
   * Must return a bare string at the top level: RPC String fast path (for length) + raw bytes; an object will
   * undergo JSON conversion of large strings (measured 6-9s main-thread long task). No more than one block ~4MB: a large message
   * reassembled on the renderer receiver is a second-level long task (measured 4.6-6.3s), after splitting into blocks.
   * The main thread handles only one small piece at a time (~50ms), so the UI is never frozen.
   * The Host side caches the full package fingerprint signature for 60s TTL + .orvletignore, and the pieces are just slices.
   */
  listWorkspaceFilesRange(params: {
    rootPath: string;
    offset: number;
    length: number;
    includeIgnored?: boolean;
  }): Promise<string>;
  /**
   * Read/write workspace ignore rules (.orvletignore) for use when editing the settings page.
   * source: "file" means the document already exists; "template" is a preview of initial content not yet created (saved only when committed).
   */
  readWorkspaceFileSearchIgnore(params: {
    rootPath: string;
  }): Promise<{ content: string; source: "file" | "template" }>;
  /**
   * Settings page operation (returns new content to fill the editor; saved only when committed):
   * "sync-gitignore" only rewrites the gitignore sync area (preserving the default section and custom area);
   * "reset-defaults" only restores the default exclusion section (preserving the gitignore area and customized area).
   */
  applyWorkspaceFileSearchIgnoreTransform(params: {
    rootPath: string;
    transform: "sync-gitignore" | "reset-defaults";
  }): Promise<{ content: string }>;
  writeWorkspaceFileSearchIgnore(params: { rootPath: string; content: string }): Promise<void>;
  /** Explicit user-entered editor command; older Hosts may not implement it. */
  runWorkspaceTextFilter?(request: SelectionFilterRequest): Promise<SelectionFilterResult>;
  /** Stops only the matching owned editor command. */
  cancelWorkspaceTextFilter?(request: SelectionFilterOwner): Promise<{ cancelled: boolean }>;
  /** Compiles a `.tex` draft with a local TeX engine and returns the PDF (specs/file-editor.md, "Live TeX preview"); older Hosts may not implement it. */
  compileWorkspaceTex?(request: TexCompileRequest): Promise<TexCompileResult>;
  /** Stops the compile of this file with this request id. */
  cancelWorkspaceTexCompile?(request: { workspaceRoot: string; workspaceIdentity?: string; path: string; requestId: string }): Promise<{ cancelled: boolean }>;
  /** Reads a file inside the workspace for the editor (specs/file-editor.md). */
  readWorkspaceTextFile(params: WorkspaceTextFileRequest): Promise<ReadWorkspaceTextFileResult>;
  /** Saves an edited file when its content hash still matches the version the draft is based on. */
  writeWorkspaceTextFile(params: WriteWorkspaceTextFileRequest): Promise<WriteWorkspaceTextFileResult>;
  /** Shared undo over saved versions (specs/file-editor.md); older Hosts may not implement it. */
  undoWorkspaceTextFile?(params: UndoWorkspaceTextFileRequest): Promise<UndoWorkspaceTextFileResult>;
  /** Redoes a shared undo step; older Hosts may not implement it. */
  redoWorkspaceTextFile?(params: UndoWorkspaceTextFileRequest): Promise<UndoWorkspaceTextFileResult>;
  /** Copies a workspace text file with overwrite protection; older Hosts may not implement it. */
  /** Guarded delete of one workspace file (hash precondition; no symlinks, directories or paths outside the workspace). */
  deleteWorkspaceFile?(params: DeleteWorkspaceTextFileRequest): Promise<DeleteWorkspaceTextFileResult>;
  exportWorkspaceTextFile?(params: ExportWorkspaceTextFileRequest): Promise<ExportWorkspaceTextFileResult>;
  /** Find in files (specs/find-in-files.md); older Hosts may not implement it. */
  findInWorkspaceFiles?(params: WorkspaceFindRequest): Promise<WorkspaceFindResult>;
  /** Stops the search started with this `searchId` (it then answers `cancelled`). */
  cancelWorkspaceFind?(params: { searchId: string }): Promise<void>;
  /** Replace in the chosen files when each still has the content the search saw. */
  replaceInWorkspaceFiles?(params: WorkspaceReplaceRequest): Promise<WorkspaceReplaceResult>;
  /** Undo a replacement while its files still hold what it wrote. */
  undoWorkspaceReplace?(params: WorkspaceUndoReplaceRequest): Promise<WorkspaceUndoReplaceResult>;
}

export const IFileService = createServiceDescriptor<IFileService>(ServiceChannels.File);
