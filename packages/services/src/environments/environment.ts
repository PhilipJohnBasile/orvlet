import type { Event } from "@orvlet/rpc";
import {
  ServiceChannels,
  type RunnerEnvironmentOperationResult,
  type RunnerEnvironmentSaveRequest,
  type RunnerEnvironmentSummary,
  type RunnerEnvironmentTarget,
  type RunnerTaskApplyResult,
  type RunnerTaskDetailView,
  type RunnerTaskDiffView,
  type RunnerTaskFetchResult,
  type RunnerTaskList,
  type RunnerTaskListRequest,
  type RunnerTaskStartRequest,
  type RunnerTaskStartResult,
  type RunnerTaskTarget,
  type DevServerCandidate,
  type EnvironmentSetupProposal,
  type EnvironmentSetupVerification,
  type EnvironmentRunOutput,
  type EnvironmentRunOutputChunk,
  type EnvironmentRunSnapshot,
  type EnvironmentWorkspaceRef,
  type ProjectEnvironmentState,
  type WorkspaceActionEntry,
  type WorktreeEnvironmentRequest,
  type WorktreeEnvironmentResult,
} from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * Worktree integration surface (specs/project-environments.md, "Worktree integration").
 * The worktree service on the same Host calls these after creating / before removing a worktree.
 */
export interface ProjectEnvironmentWorktreeHooks {
  runWorktreeSetup(request: WorktreeEnvironmentRequest): Promise<WorktreeEnvironmentResult>;
  runWorktreeCleanup(request: WorktreeEnvironmentRequest): Promise<WorktreeEnvironmentResult>;
  /** Resolves with the final snapshot, or the current one when the timeout elapses first. */
  waitForRun(runId: string, timeoutMs?: number): Promise<EnvironmentRunSnapshot | null>;
}

/**
 * Self-hosted SSH runner profiles in Settings (specs/cloud-runner-environments-row944-v153.md). Owned
 * by the window's Local Host; requests are runtime-validated there. Listing never connects; check and
 * provision connect only when called and return the runner's real output.
 */
export interface RunnerEnvironmentOperations {
  listRunnerEnvironments(): Promise<RunnerEnvironmentSummary[]>;
  saveRunnerEnvironment(request: RunnerEnvironmentSaveRequest): Promise<RunnerEnvironmentSummary>;
  /** Removes only the local profile; nothing on the runner changes. */
  removeRunnerEnvironment(request: RunnerEnvironmentTarget): Promise<void>;
  checkRunnerEnvironment(request: RunnerEnvironmentTarget): Promise<RunnerEnvironmentOperationResult>;
  provisionRunnerEnvironment(request: RunnerEnvironmentTarget): Promise<RunnerEnvironmentOperationResult>;
}

/**
 * Runner tasks of a local project (specs/cloud-runner-sessions.md, "Desktop: Runner tasks"): submit
 * to a saved runner environment, list with status, read, fetch, diff and apply. Owned by the window's
 * Local Host with the records file shared with `orvlet env`; requests are runtime-validated there.
 * Only listing (status) and the operations the user starts connect to a runner; diff and apply are
 * local.
 */
export interface RunnerTaskOperations {
  listRunnerTasks(request: RunnerTaskListRequest): Promise<RunnerTaskList>;
  startRunnerTask(request: RunnerTaskStartRequest): Promise<RunnerTaskStartResult>;
  getRunnerTask(request: RunnerTaskTarget): Promise<RunnerTaskDetailView>;
  fetchRunnerTask(request: RunnerTaskTarget): Promise<RunnerTaskFetchResult>;
  diffRunnerTask(request: RunnerTaskTarget): Promise<RunnerTaskDiffView>;
  /** Writes the runner's changes into the project's working tree; never stages or commits. */
  applyRunnerTask(request: RunnerTaskTarget): Promise<RunnerTaskApplyResult>;
}

/**
 * Agent-prepared environment setup (specs/environment-setup-assistant.md, row 1934). Inspecting is
 * read-only; the check runs the proposed commands in a fresh Git worktree that is always removed;
 * saving writes the project's environment file only with the user's approval of the verified script.
 */
export interface EnvironmentSetupOperations {
  proposeSetup(ref: EnvironmentWorkspaceRef): Promise<EnvironmentSetupProposal>;
  /** Starts the check in a fresh worktree and returns at once; poll `getSetupVerification`. */
  startSetupVerification(
    params: EnvironmentWorkspaceRef & { script: string; testCommand?: string | null },
  ): Promise<EnvironmentSetupVerification>;
  getSetupVerification(params: { verificationId: string }): Promise<EnvironmentSetupVerification | null>;
  /** Writes the verified script; `approved` must be true (the user pressed Save on that script). */
  saveVerifiedSetup(
    params: EnvironmentWorkspaceRef & { verificationId: string; approved: boolean },
  ): Promise<{ filePath: string; contentHash: string; scriptSha256: string; addedTestAction: boolean }>;
}

/** Local Host-owned project environments, dev servers, runner environment profiles and runner tasks. */
export interface IEnvironmentService
  extends ProjectEnvironmentWorktreeHooks,
    RunnerEnvironmentOperations,
    RunnerTaskOperations,
    EnvironmentSetupOperations {
  getProjectEnvironment(ref: EnvironmentWorkspaceRef): Promise<ProjectEnvironmentState>;
  /** Enables the file content the user reviewed; fails if the file changed since. */
  enableProjectEnvironment(
    params: EnvironmentWorkspaceRef & { contentHash: string },
  ): Promise<ProjectEnvironmentState>;
  disableProjectEnvironment(ref: EnvironmentWorkspaceRef): Promise<ProjectEnvironmentState>;
  /** `enabled: null` removes this project's own choice, so the repository file or the default applies again. */
  setAutoVerify(
    params: EnvironmentWorkspaceRef & { enabled: boolean | null },
  ): Promise<ProjectEnvironmentState>;
  /** Writes the template file; refuses when a file already exists. */
  createEnvironmentFile(ref: EnvironmentWorkspaceRef): Promise<ProjectEnvironmentState>;
  setSecret(params: { credentialName: string; value: string }): Promise<void>;
  deleteSecret(params: { credentialName: string }): Promise<void>;

  runSetup(ref: EnvironmentWorkspaceRef): Promise<EnvironmentRunSnapshot>;
  /** The Host resolves task attribution and validates restart admission before stopping the named old run. */
  runAction(params: EnvironmentWorkspaceRef & { actionId: string; taskId?: string; remoteSessionId?: string; restartRunId?: string }): Promise<EnvironmentRunSnapshot>;
  /** This workspace's own action entries (replace, hide or add; specs/project-environments.md). */
  getWorkspaceActions(ref: EnvironmentWorkspaceRef): Promise<WorkspaceActionEntry[]>;
  /** Saves the workspace's action entries after validating them; returns the state with the merged list. */
  setWorkspaceActions(params: EnvironmentWorkspaceRef & { actions: WorkspaceActionEntry[] }): Promise<ProjectEnvironmentState>;
  /** Runs the actions marked run-on-settle, in order of the merged list, when the environment is enabled and the folder trusted. */
  runSettleActions(ref: EnvironmentWorkspaceRef): Promise<EnvironmentRunSnapshot[]>;

  detectDevServers(ref: EnvironmentWorkspaceRef): Promise<DevServerCandidate[]>;
  startDevServer(
    params: EnvironmentWorkspaceRef & { candidateId: string },
  ): Promise<EnvironmentRunSnapshot>;
  restartDevServer(
    params: EnvironmentWorkspaceRef & { candidateId: string },
  ): Promise<EnvironmentRunSnapshot>;

  cancelRun(params: { runId: string }): Promise<EnvironmentRunSnapshot | null>;
  listRuns(ref?: EnvironmentWorkspaceRef): Promise<EnvironmentRunSnapshot[]>;
  getRunOutput(params: { runId: string }): Promise<EnvironmentRunOutput>;
  clearFinishedRuns(ref: EnvironmentWorkspaceRef): Promise<void>;

  /** Short agent instruction when auto-verify is on and a dev server URL is known, else null. */
  getAgentContextHint(ref: EnvironmentWorkspaceRef): Promise<string | null>;

  readonly onDidChangeRun: Event<EnvironmentRunSnapshot>;
  onDynamicRunOutput(runId: string): Event<EnvironmentRunOutputChunk>;
}

export const IEnvironmentService = createServiceDescriptor<IEnvironmentService>(
  ServiceChannels.Environments,
);
