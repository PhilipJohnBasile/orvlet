/**
 * Project environments and managed dev servers (specs/project-environments.md).
 *
 * Plain data types shared by the Host service (packages/services/src/environments,
 * packages/services/src/devserver) and the UI (packages/ui/src/environments). Runtime
 * validation of the checked-in file lives in the Host; nothing here performs I/O.
 */

/** Repository-relative location of the checked-in environment file. */
export const PROJECT_ENVIRONMENT_FILE_RELATIVE_PATH = ".orvlet/environment.toml";

/** Current environment file format version. */
export const PROJECT_ENVIRONMENT_FILE_VERSION = 1;

export const PROJECT_ENVIRONMENT_ACTION_ICONS = [
  "run",
  "test",
  "build",
  "debug",
  "tool",
  "globe",
] as const;
export type ProjectEnvironmentActionIcon = (typeof PROJECT_ENVIRONMENT_ACTION_ICONS)[number];

/** Identifies a local project. Identity follows `workspaceIdentity?.trim() || workspacePath`. */
export interface EnvironmentWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export interface ProjectEnvironmentScript {
  /** Shell script run with the user's login shell at the project (or worktree) root. */
  script: string;
  /** Hard limit after which the run is cancelled. */
  timeoutSeconds?: number;
}

export interface ProjectEnvironmentAction {
  /** Stable id derived from the name (lowercase slug), unique inside the file. */
  id: string;
  name: string;
  command: string;
  icon?: ProjectEnvironmentActionIcon;
  /** Header shortcut slot 1-9 (Ctrl+Alt+<slot>). */
  shortcut?: number;
  /** Runs when the workspace is settled (specs/project-environments.md, "Repository actions and workspace overrides"). */
  runOnSettle?: boolean;
  /** Stop only this task-attributed action on authoritative runtime settlement; default false. */
  stopOnSettle?: boolean;
  /** Where the action comes from once the repository's list and this workspace's list are merged. */
  source?: "repository" | "workspace";
  /** `source` is "workspace" and this replaces a repository action of the same name. */
  overrides?: boolean;
}

/**
 * One entry of a workspace's own action list. An entry whose name matches a repository action replaces it; with
 * `hidden` it hides that action in this workspace; any other entry adds an action. Stored by the Host, never in the repository.
 */
export interface WorkspaceActionEntry {
  name: string;
  /** Required unless `hidden`. */
  command?: string;
  icon?: ProjectEnvironmentActionIcon;
  shortcut?: number;
  runOnSettle?: boolean;
  /** Stop only this task-attributed action on authoritative runtime settlement; default false. */
  stopOnSettle?: boolean;
  hidden?: boolean;
}
export const WORKSPACE_ACTION_ENTRIES_MAX = 20;

export interface ProjectEnvironmentServer {
  id: string;
  name: string;
  command: string;
  /** Project-relative working directory. */
  cwd?: string;
  /** URL to open when it cannot be read from the logs. */
  url?: string;
  /** Port to poll on localhost when no URL appears in the logs. */
  port?: number;
}

export interface ProjectEnvironmentDefinition {
  version: 1;
  name?: string;
  setup?: ProjectEnvironmentScript;
  cleanup?: ProjectEnvironmentScript;
  actions: ProjectEnvironmentAction[];
  servers: ProjectEnvironmentServer[];
  /** Non-secret environment variables. */
  env: Record<string, string>;
  /** Variable name -> credential name stored in the Host credential store (never the value). */
  secrets: Record<string, string>;
  /** `auto_verify = false` in the file turns the agent's UI check off for the project (row 1820). */
  autoVerify?: boolean;
  /**
   * Layered settings the repository file sets (row 3209, `[settings]`). Absent fields inherit the
   * next layer; a present field is the repository tier, below this device and a project's own choice.
   */
  settings?: ProjectEnvironmentSettings;
}

export interface ProjectEnvironmentSettings {
  imageAttachmentMaxMb?: number;
}

export type ProjectEnvironmentFileState =
  | { status: "missing"; filePath: string }
  | { status: "invalid"; filePath: string; contentHash: string; issues: string[] }
  | {
      status: "ok";
      filePath: string;
      contentHash: string;
      definition: ProjectEnvironmentDefinition;
    };

/**
 * `trusted`: the user enabled this exact file content.
 * `changed`: the user enabled an earlier content; runs are blocked until trusted again.
 * `untrusted`: never enabled for this project.
 */
export type ProjectEnvironmentTrust = "trusted" | "changed" | "untrusted";

export interface ProjectEnvironmentState {
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  file: ProjectEnvironmentFileState;
  trust: ProjectEnvironmentTrust;
  /** Whether the agent checks its UI change in the preview: on unless the project turned it off (row 1820). */
  autoVerify: boolean;
  /** Why `autoVerify` has its value: the default, the user's choice, or `auto_verify = false` in the file. */
  autoVerifySource?: "default" | "user" | "file";
  /** Names of referenced credentials that have no stored value. */
  missingSecrets: string[];
  /**
   * Folder trust prerequisite (specs/tool-approvals.md, "Folder trust"): false while the project
   * folder is untrusted or undecided; nothing from the file runs then. Absent from older hosts.
   */
  folderTrusted?: boolean;
}

export type EnvironmentRunKind = "setup" | "cleanup" | "action" | "server";
export type EnvironmentRunStatus = "running" | "succeeded" | "failed" | "cancelled";

/** Runtime attribution captured by the process owner, never supplied by the renderer. */
export interface EnvironmentActionTaskState extends EnvironmentWorkspaceRef {
  taskId: string;
  remoteSessionId?: string;
  turnId: string;
  turnSequence: number;
  settled: boolean;
}

export interface EnvironmentRunSnapshot {
  runId: string;
  actionOwner?: EnvironmentActionTaskState;
  stopOnSettle?: boolean;
  kind: EnvironmentRunKind;
  /** Action id, server/candidate id, or `setup` / `cleanup`. */
  targetId: string;
  name: string;
  command: string;
  cwd: string;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  status: EnvironmentRunStatus;
  exitCode: number | null;
  signal?: string;
  startedAt: number;
  endedAt?: number;
  /** Detected listening URL for dev servers. */
  url?: string;
  error?: string;
}

export interface EnvironmentRunOutputChunk {
  runId: string;
  seq: number;
  stream: "stdout" | "stderr" | "system";
  text: string;
}

export interface EnvironmentRunOutput {
  runId: string;
  chunks: EnvironmentRunOutputChunk[];
  /** True when older output was dropped from the bounded buffer. */
  truncated: boolean;
}

export type DevServerCandidateSource =
  | "environment"
  | "package-json"
  | "procfile"
  | "django"
  | "rails"
  | "flask";

export interface DevServerCandidate {
  /** `env:<serverId>` for environment servers, otherwise `detected:<source>:<name>`. */
  id: string;
  name: string;
  command: string;
  /** Project-relative working directory ("" for the root). */
  cwd: string;
  source: DevServerCandidateSource;
  framework?: string;
  expectedPort?: number;
  url?: string;
}

export type WorktreeEnvironmentResult =
  | { status: "not-configured" }
  | { status: "invalid"; issues: string[] }
  | { status: "untrusted"; trust: ProjectEnvironmentTrust }
  | { status: "started"; run: EnvironmentRunSnapshot };

export interface WorktreeEnvironmentRequest {
  /** The parent project whose trusted environment file is used. */
  project: EnvironmentWorkspaceRef;
  /** Absolute path of the worktree the script runs in. */
  worktreePath: string;
}

export const DEV_SERVER_VIEWPORT_PRESETS = {
  desktop: null,
  tablet: { width: 820, height: 1180 },
  phone: { width: 390, height: 844 },
} as const;
export type DevServerViewportPreset = keyof typeof DEV_SERVER_VIEWPORT_PRESETS;

/** Returns the workspace key used for persistence and routing. */
export function getEnvironmentWorkspaceKey(ref: EnvironmentWorkspaceRef): string {
  return ref.workspaceIdentity?.trim() || ref.workspacePath;
}

// ---------------------------------------------------------------------------
// Agent-prepared environment setup (specs/environment-setup-assistant.md, row 1934)
// ---------------------------------------------------------------------------

/** One package manager or toolchain found in the repository. */
export interface EnvironmentSetupDetection {
  /** Display name, for example "pnpm" or "Cargo". */
  manager: string;
  /** Files that led to the detection, relative to the project folder. */
  evidence: string[];
  install: string;
  test?: string;
}

/** What the inspection proposes; nothing has run and nothing was written. */
export interface EnvironmentSetupProposal {
  workspaceKey: string;
  gitRepository: boolean;
  hasEnvironmentFile: boolean;
  /** True when the environment file already has a `[setup]` script: nothing is proposed then. */
  hasSetupScript: boolean;
  detections: EnvironmentSetupDetection[];
  /** The proposed `[setup]` script (empty when nothing was detected or a script already exists). */
  script: string;
  /** The proposed test command, verified after the install and offered as a "Test" action. */
  testCommand: string | null;
  notes: string[];
}

export interface EnvironmentSetupStepResult {
  name: "Install" | "Test";
  command: string;
  status: "pending" | "running" | "succeeded" | "failed" | "timed-out" | "skipped";
  exitCode: number | null;
  /** Last 4,000 characters of output. */
  outputTail: string;
}

export interface EnvironmentSetupVerification {
  verificationId: string;
  workspaceKey: string;
  status: "running" | "passed" | "failed";
  scriptSha256: string;
  testCommand: string | null;
  steps: EnvironmentSetupStepResult[];
  /** The commit the fresh worktree was created from. */
  commit?: string;
  /** True once the fresh worktree is gone. */
  worktreeRemoved: boolean;
  startedAt: number;
  endedAt?: number;
  error?: string;
}
