import type { WorktreeParkingUseAdmission } from "@orvlet/shared";
import { withWorktreeOperationAdmission, worktreeOperationTarget } from "../git/worktreeParkingAdmission.js";
// Local Host implementation of IEnvironmentService (specs/project-environments.md).
import { mkdir, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  DevServerCandidate,
  EnvironmentRunSnapshot,
  ProjectEnvironmentDefinition,
  ProjectEnvironmentFileState,
  ProjectEnvironmentState,
  ProjectEnvironmentTrust,
  WorktreeEnvironmentRequest,
  WorktreeEnvironmentResult,
} from "@orvlet/shared";
import { createServiceLogger } from "#src/logger/serviceLogger.js";
import { detectDevServerCandidates } from "#src/devserver/devServerDetection.js";
import { DevServerManager } from "#src/devserver/devServerManager.js";
import type { EnvironmentSetupOperations, IEnvironmentService, RunnerEnvironmentOperations, RunnerTaskOperations } from "./environment.js";
import {
  CREDENTIAL_NAME_PATTERN,
  credentialKeyForEnvironmentSecret,
} from "./environmentFile.js";
import { EnvironmentProcessRunner } from "./environmentProcessRunner.js";
import { createWorkspaceActionsStore, mergeWorkspaceActions, type WorkspaceActionsStore } from "./environmentLocalActions.js";
import { createActionStarter, createWorkspaceActionOperations, parseActionTaskTarget } from "./environmentWorkspaceActionOperations.js";
import { buildAutoVerifyHint, ENVIRONMENT_FILE_TEMPLATE, resolveAutoVerify } from "./environmentText.js";
import {
  createProjectEnvironmentRecordStore,
  type ProjectEnvironmentRecordStore,
} from "./environmentTrustStore.js";
import {
  assertDirectory,
  buildRunEnv,
  EnvironmentRequestError,
  findMissingSecrets,
  loadEnvironmentFile,
  resolveInsideRoot,
  resolveLocalProject,
  type LocalProject,
} from "./environmentWorkspace.js";
import { createFolderTrustSettingsAccess } from "#src/system/folderTrustSettings.js";

export interface EnvironmentSecretStore {
  load(key: string): Promise<string | null>;
  save(key: string, value: string): Promise<void>;
  delete(key: string): Promise<void>;
}

export interface CreateEnvironmentServiceOptions {
  /** The workspace's own action lists; defaults to the file under the data root. */
  workspaceActions?: WorkspaceActionsStore;
  parkingAdmission?: WorktreeParkingUseAdmission;
  records?: ProjectEnvironmentRecordStore;
  secrets?: EnvironmentSecretStore;
  runner?: EnvironmentProcessRunner;
  devServers?: DevServerManager;
  /** Base environment for runs; defaults to the Host runtime `process.env`. */
  baseEnv?: NodeJS.ProcessEnv;
  /** Folder trust prerequisite (specs/tool-approvals.md); defaults to `~/.orvlet/cli/folder-trust.json`. */
  folderTrust?: FolderTrustGate;
}

export interface FolderTrustGate {
  isAutomationAllowed(target: { workspacePath?: string; workspaceIdentity?: string }): Promise<boolean>;
}

// Runner environment and runner task operations are composed in by the Host
// (withRunnerEnvironmentOperations, withRunnerTaskOperations).
export type EnvironmentServiceImpl = Omit<IEnvironmentService, keyof RunnerEnvironmentOperations | keyof RunnerTaskOperations | keyof EnvironmentSetupOperations> & {
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
};

export function createEnvironmentService(
  options: CreateEnvironmentServiceOptions = {},
): EnvironmentServiceImpl {
  const log = createServiceLogger("environments");
  const records =
    options.records ??
    createProjectEnvironmentRecordStore(undefined, (backupPath) => {
      log.warn(undefined, "Project environment records were unreadable; nothing is trusted", {
        backupPath,
      });
    });
  const runner = options.runner ?? new EnvironmentProcessRunner();
  const devServers = options.devServers ?? new DevServerManager(runner);
  const secrets = options.secrets;
  const workspaceActions = options.workspaceActions ?? createWorkspaceActionsStore();
  const folderTrust = options.folderTrust ?? createFolderTrustSettingsAccess();

  async function isFolderTrusted(project: LocalProject): Promise<boolean> {
    try {
      return await folderTrust.isAutomationAllowed({
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      });
    } catch {
      return false; // fail closed
    }
  }

  async function describe(project: LocalProject): Promise<{
    state: ProjectEnvironmentState;
    file: ProjectEnvironmentFileState;
  }> {
    const [loaded, record, folderTrusted, localActions] = await Promise.all([
      loadEnvironmentFile(project.root),
      records.get(project.workspaceKey),
      isFolderTrusted(project),
      workspaceActions.get(project.workspaceKey).catch(() => []),
    ]);
    // The repository's actions with this workspace's replacements, hidden ones removed and additions (trust is on the file only).
    const file: ProjectEnvironmentFileState =
      loaded.status === "ok"
        ? { ...loaded, definition: { ...loaded.definition, actions: mergeWorkspaceActions(loaded.definition.actions, localActions) } }
        : loaded;
    const trustedHash = record?.trustedContentHash;
    const trust: ProjectEnvironmentTrust = !trustedHash
      ? "untrusted"
      : file.status !== "missing" && file.contentHash === trustedHash
        ? "trusted"
        : "changed";
    const missingSecrets =
      file.status === "ok" ? await findMissingSecrets(file.definition, secrets) : [];
    const autoVerify = resolveAutoVerify({ fileAutoVerify: file.status === "ok" ? file.definition.autoVerify : undefined, recordAutoVerify: record?.autoVerify });
    return {
      file,
      state: {
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        file,
        trust,
        autoVerify: autoVerify.enabled,
        autoVerifySource: autoVerify.source,
        missingSecrets,
        folderTrusted,
      },
    };
  }

  /** Re-reads the file now and requires a valid, trusted definition. */
  async function requireTrustedDefinition(
    project: LocalProject,
  ): Promise<ProjectEnvironmentDefinition> {
    const { state, file } = await describe(project);
    if (file.status === "missing") {
      throw new EnvironmentRequestError("This project has no environment file.");
    }
    if (file.status === "invalid") {
      throw new EnvironmentRequestError(
        `The environment file is invalid: ${file.issues.slice(0, 3).join("; ")}`,
      );
    }
    if (state.folderTrusted === false) {
      throw new EnvironmentRequestError("Trust this folder before running its environment scripts.");
    }
    if (state.trust !== "trusted") {
      throw new EnvironmentRequestError(
        state.trust === "changed"
          ? "The environment file changed since it was enabled. Review and enable it again."
          : "Enable this project's environment before running its commands.",
      );
    }
    return file.definition;
  }

  function logRun(run: EnvironmentRunSnapshot): EnvironmentRunSnapshot {
    log.info(undefined, "Environment run started", {
      runId: run.runId,
      kind: run.kind,
      name: run.name,
      workspaceKey: run.workspaceKey,
    });
    return run;
  }
  const startActionRun = createActionStarter({ runner, logRun, secrets, baseEnv: options.baseEnv });

  runner.onDidChangeRun((run) => {
    if (run.status !== "running") {
      log.info(undefined, "Environment run finished", {
        runId: run.runId,
        kind: run.kind,
        status: run.status,
        exitCode: run.exitCode,
      });
    }
  });

  async function startScript(
    project: LocalProject,
    definition: ProjectEnvironmentDefinition,
    kind: "setup" | "cleanup",
    targetId: string,
    cwd: string,
    worktreePath?: string,
  ): Promise<EnvironmentRunSnapshot> {
    const script = kind === "setup" ? definition.setup : definition.cleanup;
    if (!script) throw new EnvironmentRequestError(`This environment has no ${kind} script.`);
    return logRun(
      runner.start({
        kind,
        targetId,
        name: kind === "setup" ? "Setup" : "Cleanup",
        command: script.script,
        cwd,
        workspaceKey: project.workspaceKey,
        workspacePath: project.workspacePath,
        ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
        env: await buildRunEnv({
          kind,
          projectRoot: project.root,
          definition,
          secrets,
          ...(worktreePath ? { worktreePath } : {}),
          baseEnv: options.baseEnv,
        }),
        ...(script.timeoutSeconds ? { timeoutMs: script.timeoutSeconds * 1000 } : {}),
      }),
    );
  }

  async function runWorktreeScript(
    request: WorktreeEnvironmentRequest,
    kind: "setup" | "cleanup",
  ): Promise<WorktreeEnvironmentResult> {
    const project = await resolveLocalProject(request.project);
    const worktreePath = await assertDirectory(request.worktreePath, "The worktree folder");
    const { state, file } = await describe(project);
    if (file.status === "missing") return { status: "not-configured" };
    if (file.status === "invalid") return { status: "invalid", issues: file.issues };
    if (state.trust !== "trusted" || state.folderTrusted === false) {
      return { status: "untrusted", trust: state.trust };
    }
    if (!(kind === "setup" ? file.definition.setup : file.definition.cleanup)) {
      return { status: "not-configured" };
    }
    const run = await startScript(
      project,
      file.definition,
      kind,
      `worktree:${worktreePath}`,
      worktreePath,
      worktreePath,
    );
    return { status: "started", run };
  }

  async function resolveCandidate(
    project: LocalProject,
    candidateId: string,
  ): Promise<{ candidate: DevServerCandidate; definition: ProjectEnvironmentDefinition | null }> {
    const { state, file } = await describe(project);
    const definition = file.status === "ok" ? file.definition : null;
    const candidates = await detectDevServerCandidates(project.root, definition);
    const candidate = candidates.find((entry) => entry.id === candidateId);
    if (!candidate) throw new EnvironmentRequestError("That dev server is no longer available.");
    if (
      candidate.source === "environment" &&
      (state.trust !== "trusted" || state.folderTrusted === false)
    ) {
      await requireTrustedDefinition(project);
    }
    const runnable = state.trust === "trusted" && state.folderTrusted !== false;
    return { candidate, definition: runnable ? definition : null };
  }

  async function devServerInput(project: LocalProject, candidateId: string) {
    const { candidate, definition } = await resolveCandidate(project, candidateId);
    const server =
      candidate.source === "environment"
        ? definition?.servers.find((entry) => `env:${entry.id}` === candidate.id)
        : undefined;
    return {
      candidate,
      cwd: resolveInsideRoot(project.root, candidate.cwd),
      env: await buildRunEnv({
        kind: "server",
        projectRoot: project.root,
        definition,
        secrets,
        baseEnv: options.baseEnv,
      }),
      workspaceKey: project.workspaceKey,
      workspacePath: project.workspacePath,
      ...(project.workspaceIdentity ? { workspaceIdentity: project.workspaceIdentity } : {}),
      ...(server?.port !== undefined ? { pollPort: server.port } : {}),
    };
  }

  function requireCredentialName(name: string): void {
    if (typeof name !== "string" || !CREDENTIAL_NAME_PATTERN.test(name)) {
      throw new EnvironmentRequestError("The credential name is not valid.");
    }
    if (!secrets) throw new EnvironmentRequestError("Secure credential storage is unavailable.");
  }

  const service: EnvironmentServiceImpl = {
    onDidChangeRun: runner.onDidChangeRun,
    onDynamicRunOutput: (runId) => runner.onDynamicRunOutput(runId),

    async getProjectEnvironment(ref) {
      return (await describe(await resolveLocalProject(ref))).state;
    },
    async enableProjectEnvironment(params) {
      const project = await resolveLocalProject(params);
      const { file } = await describe(project);
      if (file.status !== "ok") {
        throw new EnvironmentRequestError("Only a valid environment file can be enabled.");
      }
      if (file.contentHash !== params.contentHash) {
        throw new EnvironmentRequestError(
          "The environment file changed while you were reviewing it. Review it again.",
        );
      }
      await records.update(project.workspaceKey, (current) => ({
        ...current,
        trustedContentHash: file.contentHash,
        trustedAt: Date.now(),
      }));
      log.info(undefined, "Project environment enabled", { workspaceKey: project.workspaceKey });
      return (await describe(project)).state;
    },
    async disableProjectEnvironment(ref) {
      const project = await resolveLocalProject(ref);
      await records.update(project.workspaceKey, (current) => {
        const { trustedContentHash: _hash, trustedAt: _at, ...rest } = current;
        return rest;
      });
      return (await describe(project)).state;
    },
    async setAutoVerify(params) {
      const project = await resolveLocalProject(params);
      const withoutOwn = ({ autoVerify: _own, ...rest }: Parameters<Parameters<typeof records.update>[1]>[0]) => rest;
      await records.update(project.workspaceKey, (current) => (params.enabled === null ? withoutOwn(current) : { ...withoutOwn(current), autoVerify: params.enabled }));
      return (await describe(project)).state;
    },
    async createEnvironmentFile(ref) {
      const project = await resolveLocalProject(ref);
      const { file } = await describe(project);
      await mkdir(dirname(file.filePath), { recursive: true });
      try {
        await writeFile(file.filePath, ENVIRONMENT_FILE_TEMPLATE, { encoding: "utf8", flag: "wx" });
      } catch (error) {
        if ((error as { code?: unknown })?.code === "EEXIST") {
          throw new EnvironmentRequestError("An environment file already exists.");
        }
        throw error;
      }
      return (await describe(project)).state;
    },
    async setSecret({ credentialName, value }) {
      requireCredentialName(credentialName);
      if (typeof value !== "string" || value.length === 0) {
        throw new EnvironmentRequestError("Enter a value.");
      }
      await secrets!.save(credentialKeyForEnvironmentSecret(credentialName), value);
    },
    async deleteSecret({ credentialName }) {
      requireCredentialName(credentialName);
      await secrets!.delete(credentialKeyForEnvironmentSecret(credentialName));
    },

    async runSetup(ref) {
      const project = await resolveLocalProject(ref);
      const definition = await requireTrustedDefinition(project);
      return startScript(project, definition, "setup", "setup", project.root);
    },
    async runAction(params) {
      const project = await resolveLocalProject(params);
      const definition = await requireTrustedDefinition(project);
      const action = definition.actions.find((entry) => entry.id === params.actionId);
      if (!action) throw new EnvironmentRequestError("That action is no longer in the environment file.");
      return await startActionRun(project, definition, action, parseActionTaskTarget(params), false, params.restartRunId);
    },
    ...createWorkspaceActionOperations({
      store: workspaceActions,
      resolveProject: resolveLocalProject,
      describe: async (project) => (await describe(project)).state,
      requireTrustedDefinition,
      startActionRun: (project, definition, action) => startActionRun(project, definition, action, undefined, true),
    }),
    runWorktreeSetup: (request) => runWorktreeScript(request, "setup"),
    runWorktreeCleanup: (request) => runWorktreeScript(request, "cleanup"),
    waitForRun: (runId, timeoutMs) => runner.waitForExit(runId, timeoutMs),

    async detectDevServers(ref) {
      const project = await resolveLocalProject(ref);
      const file = await loadEnvironmentFile(project.root);
      return detectDevServerCandidates(project.root, file.status === "ok" ? file.definition : null);
    },
    async startDevServer(params) {
      const project = await resolveLocalProject(params);
      return logRun(devServers.start(await devServerInput(project, params.candidateId)));
    },
    async restartDevServer(params) {
      const project = await resolveLocalProject(params);
      return logRun(await devServers.restart(await devServerInput(project, params.candidateId)));
    },

    async cancelRun({ runId }) {
      return runner.cancel(runId);
    },
    async listRuns(ref) {
      if (!ref) return runner.list();
      return runner.list((await resolveLocalProject(ref)).workspaceKey);
    },
    async getRunOutput({ runId }) {
      return runner.getOutput(runId);
    },
    async clearFinishedRuns(ref) {
      runner.clearFinished((await resolveLocalProject(ref)).workspaceKey);
    },
    async getAgentContextHint(ref) {
      const project = await resolveLocalProject(ref);
      const { state } = await describe(project);
      if (!state.autoVerify) return null;
      const url = devServers.findRunningUrl(project.workspaceKey);
      if (!url) return null;
      return buildAutoVerifyHint(url);
    },

    disposeAll: () => runner.disposeAll(),
    disposeAllAndWait: () => runner.disposeAllAndWait(),
  };
  return withWorktreeOperationAdmission(service, options.parkingAdmission, (method, args) => method === "listRuns" || method === "getRunOutput" || method === "waitForRun" ? null : worktreeOperationTarget(args));
}
