// ============================================================
// Context Source Port - host/workspace context boundary
// ============================================================

import type { ExecutionContext, TraceContext } from "../tracing/tracer.js";

export interface EnvInfo {
  cwd: string;
  /**
   * Additional folders of a multi-folder project (specs/multi-folder-projects.md), real paths on
   * the machine where the agent runs. Absent for a single-folder project.
   */
  additionalDirectories?: string[];
  /** This task's scratch folder (specs/task-scratch.md); absent for child sessions. */
  scratchDirectory?: string;
  platform: string;
  shell: string;
  osVersion: string;
  nodeVersion: string;
  // The model implementation is not an environment fact; it is only provided by the Model rendering within the current model step of the Prompt.
  isGitRepository?: boolean;
  gitBranch?: string;
  gitMainBranch?: string;
  gitUser?: string;
  gitStatus?: "clean" | "dirty" | "not_repo";
  gitStatusLines?: string[];
  recentCommits?: string[];
}

export interface UserInstructionsOptions {
  workingDirectory: string;
  projectRoot?: string;
  priorityFiles?: string[];
  maxBytes?: number;
}

export type UserInstructionSourceScope = "user" | "workspace";

export interface ResolvedUserInstructionSource {
  scope: UserInstructionSourceScope;
  filePath: string;
  fileName: string;
  content: string;
  bytesRead: number;
  sizeBytes: number;
  truncated: boolean;
  /** Bytes the limit allowed for this file when it was truncated (specs/instruction-controls.md). */
  limitBytes?: number;
  /** The file did not fit the total limit at all; only its name reaches the prompt. */
  notLoaded?: boolean;
}

export interface ResolvedUserInstructions {
  filePath: string;
  fileName: string;
  content: string;
  bytesRead: number;
  sizeBytes: number;
  truncated: boolean;
  sources?: ResolvedUserInstructionSource[];
}

export type ProjectType = "node" | "python" | "rust" | "go" | "java" | "unknown";
export type PackageManager = "npm" | "yarn" | "pnpm" | "bun";

export interface ProjectContext {
  type: ProjectType;
  packageManager?: PackageManager;
  scripts?: Record<string, string>;
  buildFiles?: string[];
}

export interface ContextSourceRequest {
  workingDirectory: string;
  currentDate?: string;
  effectiveShellDisplayName?: string;
  envInfo?: EnvInfo;
  userInstructions?: UserInstructionsOptions;
  projectContext?: ProjectContext;
  trace?: TraceContext;
}

export interface ContextSourceDiagnostic {
  code: string;
  message: string;
  path?: string;
}

export interface ContextSourceSnapshot {
  workingDirectory: string;
  envInfo: EnvInfo;
  currentDate?: string;
  userInstructions?: ResolvedUserInstructions;
  projectContext?: ProjectContext;
  /**
   * The harness the user promoted after diff review (row 1596,
   * specs/predictive-router-and-harness-rows1594-1596.md, "Product surface"), when one is active
   * and its file still hashes to the promoted text.
   */
  promotedHarness?: PromotedHarnessContext;
  diagnostics: ContextSourceDiagnostic[];
}

export interface PromotedHarnessContext {
  text: string;
  runId: string;
  candidateId: string;
  sha256: string;
}

export interface ContextSourceResolveOptions {
  signal?: AbortSignal;
  context?: ExecutionContext;
}

/**
 * Nested `AGENTS.md` lookup for files the agent touched (specs/project-knowledge.md, "Nested
 * AGENTS.md files"). The adapter walks from each file's folder up to the repository root of
 * `workspaceRoot` (or `workspaceRoot` itself without one) and returns instruction files that are not
 * in `loadedPaths`, outermost first.
 */
export interface NestedInstructionFilesRequest {
  /** Absolute paths of files the agent read, edited or wrote. */
  touchedPaths: string[];
  /** The session's workspace folder; the lookup never leaves its repository root. */
  workspaceRoot: string;
  /** Instruction files already in context (absolute paths, compared after resolving links). */
  loadedPaths: string[];
  priorityFiles?: string[];
  /** Characters of text returned per file; longer text is cut at a line boundary. */
  maxChars?: number;
  /** Most files returned by one call. */
  maxFiles?: number;
}

export interface NestedInstructionFile {
  /** Absolute path of the instruction file after resolving symbolic links. */
  filePath: string;
  /** Folder the file applies to (its parent folder). */
  directory: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
}

export interface ContextSourcePort {
  resolveContextSources(
    request: ContextSourceRequest,
    options?: ContextSourceResolveOptions,
  ): Promise<ContextSourceSnapshot>;
  /** Optional: nested instruction files for touched files. Absent means no nested lookup. */
  resolveNestedInstructionFiles?(
    request: NestedInstructionFilesRequest,
    options?: ContextSourceResolveOptions,
  ): Promise<NestedInstructionFile[]>;
}
