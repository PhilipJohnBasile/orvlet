import type { WorktreeParkingUseAdmission, WorktreeParkingUsePermit } from "@orvlet/shared";
import { requireWorktreeProcessGroupClosed } from "../../git/worktreeParkingAdmission.js";
/* oxlint-disable eslint(max-lines) -- One owner of a workspace's tasks, pipelines and pipeline runs. */
// The Local Host's IWorkspaceTaskService (specs/workspace-tasks.md). It owns discovered tasks,
// saved pipelines and the one running pipeline per workspace key; terminal launches are handed to
// the terminal service once.
import { createHash, randomUUID } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  debugWorkspaceKey,
  debugWorkspaceKeySchema,
  debugWorkspaceRequestSchema,
  parseDebugWorkbenchRequest,
  pipelineIdRequestSchema,
  pipelineRunIdRequestSchema,
  savePipelineRequestSchema,
  shadowChecksRequestSchema,
  type ShadowRunSnapshot,
  workspacePipelineSchema,
  workspaceTaskRequestSchema,
  type DebugWorkspace,
  type PipelineRunSnapshot,
  type WorkspacePipeline,
  type WorkspaceTasksSnapshot,
} from "@orvlet/shared/debug-workbench";
import { ExecutableLocator } from "@orvlet/shared/language-servers-node";
import { z } from "zod";
import type { TerminalProgramLaunch } from "../../terminal/terminal.js";
import { spawnGroupProcess, TextRing, type GroupProcess } from "../processGroup.js";
import { displayOutput } from "../testing/testExplorerService.js";
import {
  assertMayRun,
  defaultWorkbenchEnvironment,
  isLocalWorkspace,
  LOCAL_ONLY_MESSAGE,
  type WorkbenchEnvironmentProvider,
  type WorkbenchTrustCheck,
} from "../workbenchPolicy.js";
import type { IWorkspaceTaskService } from "../debugWorkbench.js";
import { createShadowWorktree, type ShadowWorktree } from "./shadowWorktree.js";
import { discoverWorkspaceTasks, type RunnableTask } from "./taskDiscovery.js";

const LAUNCH_TTL_MS = 60_000;
const STAGE_OUTPUT_CHARS = 32 * 1024;
const CANCEL_GRACE_MS = 2_000;
const MAX_PIPELINES = 50;
const PUBLISH_MS = 100;

interface Logger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface WorkspaceTaskServiceOptions {
  parkingAdmission?: WorktreeParkingUseAdmission;
  dataRoot: () => string;
  env?: NodeJS.ProcessEnv;
  isFolderTrusted?: WorkbenchTrustCheck;
  environment?: WorkbenchEnvironmentProvider;
  /** Replaces the extra executable directories (tests). */
  searchDirectories?: readonly string[];
  logger?: Logger;
  now?: () => number;
  /** Quiet period before a background shadow check (default 5 s; tests). */
  shadowDebounceMs?: number;
  /** Resume saved "Check after changes" watchers at start (default on). */
  restoreWatchers?: boolean;
}

export interface WorkspaceTaskServiceImpl extends IWorkspaceTaskService {
  /** The terminal service takes a prepared launch once (specs/workspace-tasks.md, "Running"). */
  takeTerminalLaunch(launchId: string): TerminalProgramLaunch | null;
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
}

interface StageRun {
  taskId: string;
  label: string;
  state: PipelineRunSnapshot["stages"][number]["state"];
  exitCode?: number;
  durationMs?: number;
  output: TextRing;
}

interface PipelineRun {
  parkingPermit?: WorktreeParkingUsePermit;
  id: string;
  pipelineId: string;
  name: string;
  state: PipelineRunSnapshot["state"];
  startedAt: number;
  endedAt?: number;
  message?: string;
  stages: StageRun[];
  current: GroupProcess | null;
  cancelled: boolean;
}

interface WorkspaceTasks {
  watcherPermit?: WorktreeParkingUsePermit;
  key: string;
  workspacePath: string | null;
  discovery: WorkspaceTasksSnapshot["discovery"];
  message?: string;
  tasks: RunnableTask[];
  run: PipelineRun | null;
  emitter: Emitter<WorkspaceTasksSnapshot>;
  publishTimer: ReturnType<typeof setTimeout> | null;
  workspace: DebugWorkspace | null;
  shadowRun: ShadowRun | null;
  /** Changes arrived during a run: one more run afterwards. */
  shadowRerun: boolean;
  watcher: FSWatcher | null;
  watchTimer: ReturnType<typeof setTimeout> | null;
}

const shadowConfigSchema = z.object({
  checks: z.array(z.string()).max(6),
  auto: z.boolean(),
  /** The folder to watch again when the Host starts (specs/workspace-tasks.md, "Background"). */
  workspace: z.object({ workspacePath: z.string().min(1), workspaceIdentity: z.string().optional() }).optional(),
});
type ShadowConfig = z.infer<typeof shadowConfigSchema>;
const pipelinesFileSchema = z.object({
  version: z.literal(1),
  workspaces: z.record(z.string(), z.array(workspacePipelineSchema)),
  shadow: z.record(z.string(), shadowConfigSchema).optional(),
});

const SHADOW_CHECK_TIMEOUT_MS = 10 * 60_000;
const SHADOW_DEBOUNCE_MS = 5_000;
const SHADOW_OUTPUT_CHARS = 32 * 1024;
const WATCH_IGNORED = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)/u;

interface ShadowCheckRun {
  taskId: string;
  label: string;
  state: ShadowRunSnapshot["checks"][number]["state"];
  exitCode?: number;
  durationMs?: number;
  output: TextRing;
  process: GroupProcess | null;
}

interface ShadowRun {
  parkingPermit?: WorktreeParkingUsePermit;
  id: string;
  state: ShadowRunSnapshot["state"];
  trigger: ShadowRunSnapshot["trigger"];
  startedAt: number;
  endedAt?: number;
  head?: string;
  changedFiles?: number;
  notCopied?: string;
  message?: string;
  checks: ShadowCheckRun[];
  cancelled: boolean;
  worktree: ShadowWorktree | null;
}

export function createWorkspaceTaskService(options: WorkspaceTaskServiceOptions): WorkspaceTaskServiceImpl {
  const env = options.env ?? process.env;
  const environmentFor = options.environment ?? defaultWorkbenchEnvironment(env);
  const now = options.now ?? Date.now;
  const locator = new ExecutableLocator(env, options.searchDirectories ?? ["/opt/homebrew/bin", "/usr/local/bin", join(homedir(), ".cargo", "bin")]);
  const workspaces = new Map<string, WorkspaceTasks>();
  const launches = new Map<string, { launch: TerminalProgramLaunch; expiresAt: number }>();
  const pipelinesPath = () => join(options.dataRoot(), "workspace-tasks", "pipelines.json");
  let pipelines: Map<string, WorkspacePipeline[]> | null = null;
  const shadowConfigs = new Map<string, ShadowConfig>();
  let saving: Promise<void> = Promise.resolve();

  const loadPipelines = async (): Promise<Map<string, WorkspacePipeline[]>> => {
    if (pipelines) return pipelines;
    const loaded = new Map<string, WorkspacePipeline[]>();
    try {
      const parsed = pipelinesFileSchema.safeParse(JSON.parse(await readFile(pipelinesPath(), "utf8")));
      if (parsed.success) {
        for (const [key, list] of Object.entries(parsed.data.workspaces)) loaded.set(key, list);
        for (const [key, config] of Object.entries(parsed.data.shadow ?? {})) if (!shadowConfigs.has(key)) shadowConfigs.set(key, config);
      }
    } catch {
      // No file yet, or an unreadable one that the next save replaces.
    }
    pipelines ??= loaded;
    return pipelines;
  };

  const savePipelines = () => {
    const snapshot = { version: 1 as const, workspaces: Object.fromEntries(pipelines ?? new Map()), shadow: Object.fromEntries(shadowConfigs) };
    saving = saving.then(async () => {
      const path = pipelinesPath();
      const temporary = `${path}.${process.pid}.tmp`;
      await mkdir(dirname(path), { recursive: true });
      await writeFile(temporary, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
      await rename(temporary, path);
    });
    return saving;
  };

  const stateFor = (key: string): WorkspaceTasks => {
    let state = workspaces.get(key);
    if (!state) {
      state = {
        key,
        workspacePath: null,
        discovery: "idle",
        tasks: [],
        run: null,
        emitter: new Emitter(),
        publishTimer: null,
        workspace: null,
        shadowRun: null,
        shadowRerun: false,
        watcher: null,
        watchTimer: null,
      };
      workspaces.set(key, state);
    }
    return state;
  };

  const workspaceState = (workspace: DebugWorkspace) => {
    const state = stateFor(debugWorkspaceKey(workspace));
    state.workspacePath = workspace.workspacePath;
    state.workspace = workspace;
    return state;
  };

  const snapshot = async (state: WorkspaceTasks): Promise<WorkspaceTasksSnapshot> => {
    const saved = (await loadPipelines()).get(state.key) ?? [];
    const run = state.run;
    const shadowConfig = shadowConfigs.get(state.key) ?? { checks: [], auto: false };
    const shadowRun = state.shadowRun;
    return {
      workspaceKey: state.key,
      discovery: state.discovery,
      ...(state.message ? { message: state.message } : {}),
      tasks: state.tasks.map(({ program: _program, args: _args, ...task }) => task),
      pipelines: saved,
      run: run
        ? {
            id: run.id,
            pipelineId: run.pipelineId,
            name: run.name,
            state: run.state,
            startedAt: run.startedAt,
            ...(run.endedAt !== undefined ? { endedAt: run.endedAt } : {}),
            ...(run.message ? { message: run.message } : {}),
            stages: run.stages.map((stage) => ({
              taskId: stage.taskId,
              label: stage.label,
              state: stage.state,
              ...(stage.exitCode !== undefined ? { exitCode: stage.exitCode } : {}),
              ...(stage.durationMs !== undefined ? { durationMs: stage.durationMs } : {}),
              output: stage.output.toString(),
            })),
          }
        : null,
      shadow: {
        checks: shadowConfig.checks,
        auto: shadowConfig.auto,
        run: shadowRun
          ? {
              id: shadowRun.id,
              state: shadowRun.state,
              trigger: shadowRun.trigger,
              startedAt: shadowRun.startedAt,
              ...(shadowRun.endedAt !== undefined ? { endedAt: shadowRun.endedAt } : {}),
              ...(shadowRun.head ? { head: shadowRun.head } : {}),
              ...(shadowRun.changedFiles !== undefined ? { changedFiles: shadowRun.changedFiles } : {}),
              ...(shadowRun.notCopied ? { notCopied: shadowRun.notCopied } : {}),
              ...(shadowRun.message ? { message: shadowRun.message } : {}),
              checks: shadowRun.checks.map((check) => ({
                taskId: check.taskId,
                label: check.label,
                state: check.state,
                ...(check.exitCode !== undefined ? { exitCode: check.exitCode } : {}),
                ...(check.durationMs !== undefined ? { durationMs: check.durationMs } : {}),
                output: check.output.toString(),
              })),
            }
          : null,
      },
    };
  };

  const publishNow = (state: WorkspaceTasks) => {
    if (state.publishTimer) {
      clearTimeout(state.publishTimer);
      state.publishTimer = null;
    }
    void snapshot(state).then((value) => state.emitter.fire(value));
  };

  const publishSoon = (state: WorkspaceTasks) => {
    if (state.publishTimer) return;
    state.publishTimer = setTimeout(() => publishNow(state), PUBLISH_MS);
    state.publishTimer.unref?.();
  };

  const discover = async (state: WorkspaceTasks) => {
    if (!state.workspacePath) return;
    state.discovery = "scanning";
    delete state.message;
    publishNow(state);
    try {
      state.tasks = await discoverWorkspaceTasks(state.workspacePath);
      state.discovery = "done";
      if (state.tasks.length === 0) state.message = "No tasks found. Tasks come from package.json scripts, a Makefile or Cargo.toml in the workspace folder.";
    } catch (error) {
      state.discovery = "error";
      state.message = error instanceof Error ? error.message : String(error);
    }
    publishNow(state);
  };

  const taskFor = async (state: WorkspaceTasks, taskId: string): Promise<RunnableTask> => {
    if (state.tasks.length === 0) await discover(state);
    const task = state.tasks.find((candidate) => candidate.id === taskId);
    if (!task) throw new Error("That task is no longer in the list. Refresh the tasks and try again.");
    return task;
  };

  const executable = async (program: string): Promise<string> => {
    const found = await locator.find(program);
    if (!found) throw new Error(`${program} was not found on this Mac.`);
    return found;
  };

  const runStages = async (state: WorkspaceTasks, run: PipelineRun, tasks: RunnableTask[], workspace: DebugWorkspace) => {
    run.parkingPermit = await options.parkingAdmission?.acquireUse(workspace);
    try {
    const childEnv = await environmentFor(workspace);
    for (let index = 0; index < run.stages.length; index += 1) {
      const stage = run.stages[index]!;
      if (run.cancelled) break;
      const task = tasks[index]!;
      stage.state = "running";
      publishNow(state);
      const started = now();
      let file: string;
      try {
        file = await executable(task.program);
      } catch (error) {
        stage.output.append(`${error instanceof Error ? error.message : String(error)}\n`);
        stage.state = "failed";
        stage.durationMs = now() - started;
        break;
      }
      const handle = spawnGroupProcess(file, task.args, { cwd: workspace.workspacePath, env: childEnv, stdin: "ignore" });
      run.current = handle;
      const append = (chunk: Buffer) => {
        stage.output.append(displayOutput(chunk.toString("utf8")));
        publishSoon(state);
      };
      handle.child.stdout?.on("data", append);
      handle.child.stderr?.on("data", append);
      const { code, signal } = await handle.exited;
      // Anything the stage left running in its group ends with it.
      await handle.terminate(0);
      await requireWorktreeProcessGroupClosed(handle.child.pid);
      run.current = null;
      stage.durationMs = now() - started;
      if (code !== null) stage.exitCode = code;
      if (run.cancelled) {
        stage.state = "cancelled";
        break;
      }
      stage.state = code === 0 ? "passed" : "failed";
      if (code !== 0) {
        if (signal) stage.output.append(`\n(ended by ${signal})\n`);
        break;
      }
    }
    for (const stage of run.stages) if (stage.state === "pending") stage.state = run.cancelled ? "cancelled" : "skipped";
    run.state = run.cancelled ? "cancelled" : run.stages.every((stage) => stage.state === "passed") ? "passed" : "failed";
    if (run.state === "failed") {
      const failed = run.stages.find((stage) => stage.state === "failed");
      if (failed) run.message = `${failed.label} failed${failed.exitCode !== undefined ? ` (exit code ${failed.exitCode})` : ""}.`;
    }
    run.endedAt = now();
    options.logger?.info("Pipeline finished", { workspaceKey: state.key, state: run.state });
    publishNow(state);
    } finally { if (!run.current) { run.parkingPermit?.release(); delete run.parkingPermit; } }
  };

  // Shadow checks (specs/workspace-tasks.md, "Shadow checks") ------------------------------------

  /** One folder per workspace key, so a leftover can be removed without touching other workspaces. */
  const shadowRoot = (key: string) => join(options.dataRoot(), "shadow", createHash("sha256").update(key).digest("hex").slice(0, 16));

  const runShadow = async (state: WorkspaceTasks, workspace: DebugWorkspace, trigger: ShadowRun["trigger"]): Promise<string> => {
    await assertMayRun(workspace, options.isFolderTrusted);
    if (state.shadowRun && (state.shadowRun.state === "preparing" || state.shadowRun.state === "running")) {
      if (trigger === "changes") {
        state.shadowRerun = true;
        return state.shadowRun.id;
      }
      throw new Error("A shadow check is already running in this workspace.");
    }
    const config = shadowConfigs.get(state.key);
    if (!config || config.checks.length === 0) throw new Error("Choose the checks to run first.");
    if (state.tasks.length === 0) await discover(state);
    const tasks = config.checks.map((taskId) => state.tasks.find((task) => task.id === taskId));
    const missing = config.checks.filter((_taskId, index) => !tasks[index]);
    if (missing.length > 0) throw new Error(`These checks no longer exist: ${missing.join(", ")}.`);
    const id = randomUUID();
    const run: ShadowRun = {
      id,
      state: "preparing",
      trigger,
      startedAt: now(),
      checks: tasks.map((task) => ({ taskId: task!.id, label: task!.command, state: "pending" as const, output: new TextRing(SHADOW_OUTPUT_CHARS), process: null })),
      cancelled: false,
      worktree: null,
    };
    run.parkingPermit = await options.parkingAdmission?.acquireUse(workspace);
    state.shadowRun = run;
    state.shadowRerun = false;
    publishNow(state);
    void (async () => {
      let outcome: ShadowRun["state"] = "error";
      try {
        const childEnv = await environmentFor(workspace);
        // A folder left by a Host that ended during a run goes first.
        await rm(shadowRoot(state.key), { recursive: true, force: true }).catch(() => undefined);
        run.worktree = await createShadowWorktree({
          workspacePath: workspace.workspacePath,
          path: join(shadowRoot(state.key), id),
          env: childEnv,
          hooksPath: join(options.dataRoot(), "shadow-hooks"),
        });
        run.head = run.worktree.head;
        run.changedFiles = run.worktree.changedFiles;
        if (run.worktree.notCopied) run.notCopied = run.worktree.notCopied;
        if (run.cancelled) throw new Error("cancelled");
        run.state = "running";
        publishNow(state);
        await Promise.all(
          run.checks.map(async (check, index) => {
            const task = tasks[index]!;
            const started = now();
            check.state = "running";
            let file: string;
            try {
              file = await executable(task.program);
            } catch (error) {
              check.output.append(`${error instanceof Error ? error.message : String(error)}\n`);
              check.state = "failed";
              return;
            }
            const handle = spawnGroupProcess(file, task.args, { cwd: run.worktree!.checkPath, env: childEnv, stdin: "ignore" });
            check.process = handle;
            const append = (chunk: Buffer) => {
              check.output.append(displayOutput(chunk.toString("utf8")));
              publishSoon(state);
            };
            handle.child.stdout?.on("data", append);
            handle.child.stderr?.on("data", append);
            let timedOut = false;
            const timer = setTimeout(() => {
              timedOut = true;
              void handle.terminate(CANCEL_GRACE_MS);
            }, SHADOW_CHECK_TIMEOUT_MS);
            timer.unref?.();
            const { code } = await handle.exited;
            clearTimeout(timer);
            // Anything the check left running in its group ends with it.
            await handle.terminate(0);
            await requireWorktreeProcessGroupClosed(handle.child.pid);
            check.process = null;
            check.durationMs = now() - started;
            if (code !== null) check.exitCode = code;
            check.state = run.cancelled ? "cancelled" : timedOut ? "timedOut" : code === 0 ? "passed" : "failed";
          }),
        );
        outcome = run.cancelled ? "cancelled" : run.checks.every((check) => check.state === "passed") ? "passed" : "failed";
        if (outcome === "failed") {
          const failed = run.checks.filter((check) => check.state !== "passed").map((check) => check.label);
          run.message = `${failed.length} of ${run.checks.length} checks failed: ${failed.join(", ")}.`;
        }
      } catch (error) {
        for (const check of run.checks) if (check.state === "pending" || check.state === "running") check.state = "cancelled";
        outcome = run.cancelled ? "cancelled" : "error";
        if (!run.cancelled) run.message = error instanceof Error ? error.message : String(error);
      } finally {
        // The run ends only after its worktree is gone.
        let cleanupComplete = false;
        try { if (run.checks.every((check) => check.process === null)) { await run.worktree?.remove(); cleanupComplete = true; } else outcome = "error"; }
        catch (error) { run.message = `Shadow cleanup is incomplete: ${error instanceof Error ? error.message : String(error)}`; outcome = "error"; }
        if (cleanupComplete) { run.worktree = null; run.parkingPermit?.release(); delete run.parkingPermit; }
        run.state = outcome;
        run.endedAt = now();
        options.logger?.info("Shadow check finished", { workspaceKey: state.key, state: run.state, trigger });
        publishNow(state);
        if (state.shadowRerun && shadowConfigs.get(state.key)?.auto && !run.cancelled) {
          state.shadowRerun = false;
          void runShadow(state, workspace, "changes").catch(() => undefined);
        }
      }
    })().catch((error: unknown) => options.logger?.warn("Shadow cleanup failed; parking admission retained", { reason: error instanceof Error ? error.message : String(error) }));
    return id;
  };

  const stopWatching = (state: WorkspaceTasks) => {
    state.watcher?.close();
    state.watcher = null;
    state.watcherPermit?.release(); delete state.watcherPermit;
    if (state.watchTimer) clearTimeout(state.watchTimer);
    state.watchTimer = null;
  };

  const startWatching = async (state: WorkspaceTasks, workspace: DebugWorkspace) => {
    stopWatching(state);
    const dataRoot = options.dataRoot();
    try {
      state.watcherPermit = await options.parkingAdmission?.acquireUse(workspace);
      state.watcher = watch(workspace.workspacePath, { recursive: true }, (_event, file) => {
        const name = typeof file === "string" ? file : "";
        if (!name || WATCH_IGNORED.test(name) || join(workspace.workspacePath, name).startsWith(dataRoot)) return;
        if (state.watchTimer) clearTimeout(state.watchTimer);
        state.watchTimer = setTimeout(() => {
          state.watchTimer = null;
          void runShadow(state, workspace, "changes").catch((error: unknown) =>
            options.logger?.warn("Background shadow check did not start", { reason: error instanceof Error ? error.message : String(error) }),
          );
        }, options.shadowDebounceMs ?? SHADOW_DEBOUNCE_MS);
        state.watchTimer.unref?.();
      });
      state.watcher.unref?.();
    } catch (error) {
      state.watcherPermit?.release(); delete state.watcherPermit;
      state.message = `Watching the folder failed: ${error instanceof Error ? error.message : String(error)}`;
    }
  };

  /** Resumes "Check after changes" for the saved folders (runs still check trust each time). */
  const restoreWatchers = async () => {
    await loadPipelines();
    for (const [key, config] of shadowConfigs) {
      if (!config.auto || !config.workspace) continue;
      const workspace: DebugWorkspace = config.workspace;
      if (debugWorkspaceKey(workspace) !== key || !isLocalWorkspace(workspace)) continue;
      const state = workspaceState(workspace);
      await startWatching(state, workspace);
    }
  };
  const restored = options.restoreWatchers === false ? Promise.resolve() : restoreWatchers().catch(() => undefined);

  const service: WorkspaceTaskServiceImpl = {
    onDynamicState(workspaceKey) {
      const key = debugWorkspaceKeySchema.safeParse(workspaceKey).success ? workspaceKey : "";
      return (listener) => {
        const state = stateFor(key);
        void snapshot(state).then(listener);
        return state.emitter.event(listener);
      };
    },
    async getState(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      return snapshot(workspaceState(parsed.workspace));
    },
    async discover(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      if (!isLocalWorkspace(parsed.workspace)) throw new Error(LOCAL_ONLY_MESSAGE);
      await discover(workspaceState(parsed.workspace));
    },
    async prepareTerminal(request) {
      const parsed = parseDebugWorkbenchRequest(workspaceTaskRequestSchema, request, "task request");
      await assertMayRun(parsed.workspace, options.isFolderTrusted);
      const state = workspaceState(parsed.workspace);
      const task = await taskFor(state, parsed.taskId);
      const file = await executable(task.program);
      const launchId = randomUUID();
      for (const [id, entry] of launches) if (entry.expiresAt < now()) launches.delete(id);
      launches.set(launchId, {
        expiresAt: now() + LAUNCH_TTL_MS,
        launch: {
          file,
          args: task.args,
          cwd: parsed.workspace.workspacePath,
          env: await environmentFor(parsed.workspace),
          label: task.command,
          onStarted: () => undefined,
          onExit: () => undefined,
        },
      });
      options.logger?.info("Task terminal prepared", { workspaceKey: state.key, source: task.source });
      return { launchId, title: task.command };
    },
    takeTerminalLaunch(launchId) {
      const entry = launches.get(launchId);
      if (!entry) return null;
      launches.delete(launchId);
      return entry.expiresAt >= now() ? entry.launch : null;
    },
    async savePipeline(request) {
      const parsed = parseDebugWorkbenchRequest(savePipelineRequestSchema, request, "pipeline");
      const state = workspaceState(parsed.workspace);
      const all = await loadPipelines();
      const list = [...(all.get(state.key) ?? [])];
      const id = parsed.id ?? randomUUID().slice(0, 12);
      const pipeline: WorkspacePipeline = { id, name: parsed.name, stages: parsed.stages };
      const index = list.findIndex((entry) => entry.id === id);
      if (index >= 0) list[index] = pipeline;
      else {
        if (list.length >= MAX_PIPELINES) throw new Error(`A workspace can have at most ${MAX_PIPELINES} pipelines.`);
        list.push(pipeline);
      }
      all.set(state.key, list);
      await savePipelines();
      publishNow(state);
      return { id };
    },
    async deletePipeline(request) {
      const parsed = parseDebugWorkbenchRequest(pipelineIdRequestSchema, request, "pipeline");
      const state = workspaceState(parsed.workspace);
      const all = await loadPipelines();
      all.set(state.key, (all.get(state.key) ?? []).filter((entry) => entry.id !== parsed.id));
      await savePipelines();
      publishNow(state);
    },
    async runPipeline(request) {
      const parsed = parseDebugWorkbenchRequest(pipelineIdRequestSchema, request, "pipeline");
      await assertMayRun(parsed.workspace, options.isFolderTrusted);
      const state = workspaceState(parsed.workspace);
      if (state.run?.state === "running") throw new Error("A pipeline is already running in this workspace.");
      const pipeline = ((await loadPipelines()).get(state.key) ?? []).find((entry) => entry.id === parsed.id);
      if (!pipeline) throw new Error("That pipeline no longer exists.");
      if (state.tasks.length === 0) await discover(state);
      const tasks = pipeline.stages.map((taskId) => state.tasks.find((task) => task.id === taskId));
      const missing = pipeline.stages.filter((_taskId, index) => !tasks[index]);
      if (missing.length > 0) throw new Error(`These tasks no longer exist: ${missing.join(", ")}. Edit the pipeline.`);
      const run: PipelineRun = {
        id: randomUUID(),
        pipelineId: pipeline.id,
        name: pipeline.name,
        state: "running",
        startedAt: now(),
        stages: tasks.map((task) => ({ taskId: task!.id, label: task!.command, state: "pending" as const, output: new TextRing(STAGE_OUTPUT_CHARS) })),
        current: null,
        cancelled: false,
      };
      state.run = run;
      publishNow(state);
      options.logger?.info("Pipeline starting", { workspaceKey: state.key, stages: run.stages.length });
      void runStages(state, run, tasks as RunnableTask[], parsed.workspace).catch((error: unknown) => { run.state = "failed"; run.message = error instanceof Error ? error.message : String(error); run.endedAt = now(); publishNow(state); });
      return { runId: run.id };
    },
    async cancelPipeline(request) {
      const parsed = parseDebugWorkbenchRequest(pipelineRunIdRequestSchema, request, "pipeline run");
      const run = workspaceState(parsed.workspace).run;
      if (!run || run.id !== parsed.runId || run.state !== "running") return;
      run.cancelled = true;
      await run.current?.terminate(CANCEL_GRACE_MS);
    },
    async setShadowChecks(request) {
      const parsed = parseDebugWorkbenchRequest(shadowChecksRequestSchema, request, "shadow checks");
      // Existing startup owner settles before a user change may replace its watcher.
      await restored;
      if (!isLocalWorkspace(parsed.workspace)) throw new Error(LOCAL_ONLY_MESSAGE);
      const state = workspaceState(parsed.workspace);
      if (state.tasks.length === 0) await discover(state);
      const unknown = parsed.checks.filter((taskId) => !state.tasks.some((task) => task.id === taskId));
      if (unknown.length > 0) throw new Error(`Unknown tasks: ${unknown.join(", ")}.`);
      if (parsed.auto) await assertMayRun(parsed.workspace, options.isFolderTrusted);
      await loadPipelines();
      shadowConfigs.set(state.key, {
        checks: [...new Set(parsed.checks)],
        auto: parsed.auto && parsed.checks.length > 0,
        workspace: {
          workspacePath: parsed.workspace.workspacePath,
          ...(parsed.workspace.workspaceIdentity ? { workspaceIdentity: parsed.workspace.workspaceIdentity } : {}),
        },
      });
      await savePipelines();
      if (parsed.auto && parsed.checks.length > 0) await startWatching(state, parsed.workspace);
      else stopWatching(state);
      publishNow(state);
    },
    async runShadowCheck(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "shadow check");
      const state = workspaceState(parsed.workspace);
      await loadPipelines();
      return { runId: await runShadow(state, parsed.workspace, "manual") };
    },
    async cancelShadowCheck(request) {
      const parsed = parseDebugWorkbenchRequest(pipelineRunIdRequestSchema, request, "shadow check");
      const run = workspaceState(parsed.workspace).shadowRun;
      if (!run || run.id !== parsed.runId || (run.state !== "running" && run.state !== "preparing")) return;
      run.cancelled = true;
      await Promise.all(run.checks.map((check) => check.process?.terminate(CANCEL_GRACE_MS)));
    },
    disposeAll() {
      void service.disposeAllAndWait();
    },
    async disposeAllAndWait() {
      await restored;
      await Promise.all(
        [...workspaces.values()].map(async (state) => {
          if (state.run?.state === "running") {
            state.run.cancelled = true;
            await state.run.current?.terminate(500);
          }
          stopWatching(state);
          const shadow = state.shadowRun;
          if (shadow && (shadow.state === "running" || shadow.state === "preparing")) {
            shadow.cancelled = true;
            await Promise.all(shadow.checks.map((check) => check.process?.terminate(500)));
            await shadow.worktree?.remove().catch(() => undefined);
          }
          if (state.publishTimer) clearTimeout(state.publishTimer);
          state.emitter.dispose();
        }),
      );
      launches.clear();
      await saving.catch(() => undefined);
    },
  };
  return service;
}
