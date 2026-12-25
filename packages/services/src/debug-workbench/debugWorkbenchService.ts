/* oxlint-disable eslint(max-lines) -- The workbench owner: breakpoints, sessions and their commands in one place (single owner). */
// The Local Host's IDebugWorkbenchService (specs/debug-workbench.md). It is the only owner of the
// user's breakpoints and debug sessions; the renderer renders its snapshots and sends commands.
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Emitter } from "@orvlet/rpc";
import {
  DEBUG_WORKBENCH_LIMITS,
  debugAttachRequestSchema,
  debugBreakpointConditionRequestSchema,
  debugBreakpointTargetSchema,
  debugControlRequestSchema,
  debugEvaluateRequestSchema,
  debugLaunchRequestSchema,
  debugScopesRequestSchema,
  debugSessionRequestSchema,
  debugVariablesRequestSchema,
  debugWorkspaceKey,
  debugWorkspaceKeySchema,
  debugWorkspaceRequestSchema,
  parseDebugWorkbenchRequest,
  type DebugAdapterInfo,
  type DebugAttachRequest,
  type DebugBreakpoint,
  type DebugInternalLaunchRequest,
  type DebugWorkbenchSnapshot,
  type DebugWorkspace,
} from "@orvlet/shared/debug-workbench";
import { BreakpointStore, type StoredBreakpoint } from "./breakpointStore.js";
import type { DapEndpoint } from "./dapClient.js";
import { detectDebugAdapters, selectAdapter, type AdapterDetectionOptions, type DetectedAdapter } from "./debugAdapters.js";
import type { IDebugWorkbenchService } from "./debugWorkbench.js";
import { WorkbenchDebugSession, type SessionBreakpointResult } from "./debugSession.js";
import { isLoopbackHost, NodeInspectorAdapter } from "./nodeInspectorAdapter.js";
import { startStdioAdapter } from "./stdioAdapterEndpoint.js";
import {
  assertMayRun,
  defaultWorkbenchEnvironment,
  inspectProcess,
  resolveInsideWorkspace,
  type ProcessInspector,
  type WorkbenchEnvironmentProvider,
  type WorkbenchTrustCheck,
} from "./workbenchPolicy.js";

const OUTPUT_PUBLISH_MS = 50;

interface Logger {
  info(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
}

export interface DebugWorkbenchServiceOptions {
  /** `{data root}`; breakpoints are kept in `{data root}/debug-workbench/breakpoints.json`. */
  dataRoot: () => string;
  env?: NodeJS.ProcessEnv;
  detection?: Omit<AdapterDetectionOptions, "env">;
  logger?: Logger;
  /** Folder trust gate (`isAutomationAllowed`); without it nothing may start. */
  isFolderTrusted?: WorkbenchTrustCheck;
  /** Environment of adapters and debuggees; default: the shell environment policy on `env`. */
  environment?: WorkbenchEnvironmentProvider;
  /** Replaces the `ps` lookup before attach by process id (tests). */
  inspectProcess?: ProcessInspector;
}

interface LiveBreakpoint extends DebugBreakpoint {
  /** The adapter's id, for `breakpoint` events. */
  adapterId?: number;
}

interface WorkspaceState {
  key: string;
  workspacePath: string | null;
  breakpoints: LiveBreakpoint[];
  session: WorkbenchDebugSession | null;
  emitter: Emitter<DebugWorkbenchSnapshot>;
  publishTimer: ReturnType<typeof setTimeout> | null;
}

export interface DebugWorkbenchServiceImpl extends IDebugWorkbenchService {
  /** Launch used by the Test Explorer's "Debug test". */
  launchValidated(request: DebugInternalLaunchRequest): Promise<{ sessionId: string }>;
  /** Host shutdown: ends every session or run (the watchdog covers a Host that dies first). */
  disposeAll(): void;
  disposeAllAndWait(): Promise<void>;
}

function isInside(root: string, path: string): boolean {
  const relation = relative(root, path);
  return relation === "" || (!relation.startsWith("..") && !isAbsolute(relation));
}

function byFile(breakpoints: readonly LiveBreakpoint[]): Map<string, LiveBreakpoint[]> {
  const files = new Map<string, LiveBreakpoint[]>();
  for (const breakpoint of breakpoints) {
    const list = files.get(breakpoint.path) ?? [];
    list.push(breakpoint);
    files.set(breakpoint.path, list);
  }
  for (const list of files.values()) list.sort((left, right) => left.line - right.line);
  return files;
}

export function createDebugWorkbenchService(options: DebugWorkbenchServiceOptions): DebugWorkbenchServiceImpl {
  const env = options.env ?? process.env;
  const environmentFor = options.environment ?? defaultWorkbenchEnvironment(env);
  const store = new BreakpointStore(() => join(options.dataRoot(), "debug-workbench", "breakpoints.json"));
  const workspaces = new Map<string, WorkspaceState>();
  let adapters: Promise<DetectedAdapter[]> | null = null;

  const detect = (refresh = false): Promise<DetectedAdapter[]> => {
    if (refresh || !adapters) adapters = detectDebugAdapters({ env, ...options.detection });
    return adapters;
  };

  const stateFor = (key: string): WorkspaceState => {
    let state = workspaces.get(key);
    if (!state) {
      state = {
        key,
        workspacePath: null,
        breakpoints: store.get(key).map((entry) => ({ ...entry })),
        session: null,
        emitter: new Emitter<DebugWorkbenchSnapshot>(),
        publishTimer: null,
      };
      workspaces.set(key, state);
    }
    return state;
  };

  const workspaceState = async (workspace: DebugWorkspace): Promise<WorkspaceState> => {
    await store.load();
    const state = stateFor(debugWorkspaceKey(workspace));
    state.workspacePath = workspace.workspacePath;
    return state;
  };

  const snapshot = (state: WorkspaceState): DebugWorkbenchSnapshot => ({
    workspaceKey: state.key,
    breakpoints: state.breakpoints.map(({ adapterId: _adapterId, ...breakpoint }) => breakpoint),
    session: state.session?.snapshot() ?? null,
    ...(store.warning ? { warning: store.warning } : {}),
  });

  const publishNow = (state: WorkspaceState) => {
    if (state.publishTimer) {
      clearTimeout(state.publishTimer);
      state.publishTimer = null;
    }
    state.emitter.fire(snapshot(state));
  };

  /** Output arrives in bursts; other changes publish at once. */
  const publishSoon = (state: WorkspaceState) => {
    if (state.publishTimer) return;
    state.publishTimer = setTimeout(() => publishNow(state), OUTPUT_PUBLISH_MS);
    state.publishTimer.unref?.();
  };

  const persist = (state: WorkspaceState) => {
    store.set(
      state.key,
      state.breakpoints.map((entry): StoredBreakpoint => ({ path: entry.path, line: entry.line, ...(entry.condition ? { condition: entry.condition } : {}) })),
    );
  };

  const applyResults = (state: WorkspaceState, path: string, results: readonly SessionBreakpointResult[]) => {
    const list = byFile(state.breakpoints).get(path) ?? [];
    list.forEach((breakpoint, index) => {
      const result = results[index];
      if (!result) return;
      breakpoint.verified = result.verified;
      if (result.line !== undefined && result.line !== breakpoint.line) breakpoint.boundLine = result.line;
      else delete breakpoint.boundLine;
      if (result.message) breakpoint.message = result.message;
      else delete breakpoint.message;
      if (result.id !== undefined) breakpoint.adapterId = result.id;
    });
  };

  const clearVerification = (state: WorkspaceState) => {
    for (const breakpoint of state.breakpoints) {
      delete breakpoint.verified;
      delete breakpoint.boundLine;
      delete breakpoint.message;
      delete breakpoint.adapterId;
    }
  };

  /** Sends one file's breakpoints to the live session and records the answer. */
  const syncFile = async (state: WorkspaceState, path: string) => {
    const session = state.session;
    if (!session?.live || session.state === "starting") return;
    const list = byFile(state.breakpoints).get(path) ?? [];
    try {
      const results = await session.sendBreakpoints(
        path,
        list.map((entry) => ({ line: entry.line, ...(entry.condition ? { condition: entry.condition } : {}) })),
      );
      if (state.session === session) applyResults(state, path, results);
    } catch (error) {
      for (const entry of list) entry.message = error instanceof Error ? error.message : String(error);
    }
    publishNow(state);
  };

  const requireBreakpointPath = (workspace: DebugWorkspace, path: string): string => {
    const absolute = resolve(workspace.workspacePath, path);
    if (!isInside(workspace.workspacePath, absolute)) throw new Error("Breakpoints can be set only in files of this workspace.");
    return absolute;
  };

  const requireSession = (state: WorkspaceState, sessionId: string): WorkbenchDebugSession => {
    const session = state.session;
    if (!session || session.id !== sessionId) throw new Error("That debug session has ended.");
    return session;
  };

  const startSession = async (
    state: WorkspaceState,
    workspace: DebugWorkspace,
    input: { kind: "launch"; request: DebugInternalLaunchRequest } | { kind: "attach"; request: DebugAttachRequest },
  ): Promise<{ sessionId: string }> => {
    // Nothing runs before these checks (specs/debug-workbench.md, "Security").
    await assertMayRun(workspace, options.isFolderTrusted);
    if (state.session?.live) throw new Error("A debug session is already running in this workspace. Stop it first.");
    const detected = await detect();
    const workspacePath = workspace.workspacePath;
    let adapter: DetectedAdapter;
    let label: string;
    let startArgs: Record<string, unknown>;
    if (input.kind === "launch") {
      const request = input.request;
      const program = await resolveInsideWorkspace(workspacePath, request.program, "program");
      const cwd = request.cwd ? await resolveInsideWorkspace(workspacePath, request.cwd, "working folder") : workspacePath;
      adapter = selectAdapter(detected, program, request.adapter);
      label = request.label ?? relative(workspacePath, program) ?? program;
      startArgs = {
        ...adapter.launchDefaults,
        program,
        args: request.args ?? [],
        cwd,
        stopOnEntry: request.stopOnEntry === true,
        ...(request.runtimeArgs && adapter.info.name === "node" ? { runtimeArgs: request.runtimeArgs } : {}),
      };
    } else {
      const request = input.request;
      adapter = selectAdapter(detected, "", request.adapter);
      const host = request.host?.trim() || "127.0.0.1";
      if (request.port !== undefined && !isLoopbackHost(host)) throw new Error("Attach works only with programs on this Mac (127.0.0.1, localhost or ::1).");
      label = request.pid !== undefined ? `Process ${request.pid}` : `${host}:${request.port}`;
      if (request.pid !== undefined) {
        // Only the user's own processes; the Node adapter also checks the executable is node.
        const info = await (options.inspectProcess ?? inspectProcess)(request.pid);
        if (!info) throw new Error(`No process ${request.pid} was found.`);
        if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
          throw new Error(`Process ${request.pid} belongs to another user; it was not attached.`);
        }
      }
      if (adapter.info.name === "node") {
        startArgs = { ...(request.pid !== undefined ? { pid: request.pid } : {}), ...(request.port !== undefined ? { port: request.port, host } : {}) };
      } else if (adapter.info.name === "debugpy") {
        startArgs = request.pid !== undefined ? { processId: request.pid, justMyCode: true } : { connect: { host, port: request.port }, justMyCode: true };
      } else {
        startArgs = request.pid !== undefined ? { pid: request.pid } : { "gdb-remote-hostname": host, "gdb-remote-port": request.port };
      }
    }
    const childEnv = await environmentFor(workspace);
    const endpoint: DapEndpoint =
      adapter.info.name === "node"
        ? new NodeInspectorAdapter({
            nodePath: adapter.executable,
            env: childEnv,
            cwd: workspacePath,
            ...(options.inspectProcess ? { inspectProcess: options.inspectProcess } : {}),
          })
        : startStdioAdapter({ command: adapter.executable, args: adapter.args, cwd: workspacePath, env: { ...childEnv, ...adapter.env } });
    // Adapters report real paths; frames are shown with the workspace's own spelling.
    const realRoot = await realpath(workspacePath).catch(() => workspacePath);
    const mapPath = (path: string) => (realRoot !== workspacePath && isInside(realRoot, path) ? join(workspacePath, relative(realRoot, path)) : path);
    const sessionId = randomUUID();
    const session: WorkbenchDebugSession = new WorkbenchDebugSession({
      id: sessionId,
      adapter: adapter.info.name,
      kind: input.kind,
      label,
      endpoint,
      mapPath,
      onChange: () => {
        if (state.session !== session) return;
        if (!session.live) {
          clearVerification(state);
          options.logger?.info("Debug session ended", { adapter: adapter.info.name, workspaceKey: state.key });
        }
        publishSoon(state);
      },
      onBreakpointEvent: (update) => {
        if (state.session !== session) return;
        const breakpoint = state.breakpoints.find((entry) => entry.adapterId === update.id);
        if (!breakpoint) return;
        breakpoint.verified = update.verified;
        if (update.line !== undefined && update.line !== breakpoint.line) breakpoint.boundLine = update.line;
        if (update.message) breakpoint.message = update.message;
        else if (update.verified) delete breakpoint.message;
        publishSoon(state);
      },
    });
    clearVerification(state);
    state.session = session;
    publishNow(state);
    options.logger?.info("Debug session starting", { adapter: adapter.info.name, kind: input.kind, workspaceKey: state.key });
    const files = new Map(
      [...byFile(state.breakpoints)].map(([path, list]) => [path, list.map((entry) => ({ line: entry.line, ...(entry.condition ? { condition: entry.condition } : {}) }))]),
    );
    try {
      await session.start(startArgs, adapter.info.name === "debugpy" ? "python" : adapter.info.name, files, (path, results) => applyResults(state, path, results));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await session.end();
      throw new Error(`The debugger could not start: ${message}`);
    } finally {
      publishNow(state);
    }
    return { sessionId };
  };

  const service: DebugWorkbenchServiceImpl = {
    async listAdapters(request) {
      const refresh = request?.refresh === true;
      return (await detect(refresh)).map((adapter): DebugAdapterInfo => adapter.info);
    },
    onDynamicState(workspaceKey) {
      const key = debugWorkspaceKeySchema.safeParse(workspaceKey).success ? workspaceKey : "";
      return (listener) => {
        const state = stateFor(key);
        void store.load().then(() => {
          if (state.breakpoints.length === 0 && !state.session) state.breakpoints = store.get(key).map((entry) => ({ ...entry }));
          listener(snapshot(state));
        });
        return state.emitter.event(listener);
      };
    },
    async getState(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      return snapshot(await workspaceState(parsed.workspace));
    },
    async toggleBreakpoint(request) {
      const parsed = parseDebugWorkbenchRequest(debugBreakpointTargetSchema, request, "breakpoint request");
      const state = await workspaceState(parsed.workspace);
      const path = requireBreakpointPath(parsed.workspace, parsed.path);
      const index = state.breakpoints.findIndex((entry) => entry.path === path && entry.line === parsed.line);
      if (index >= 0) state.breakpoints.splice(index, 1);
      else {
        if (state.breakpoints.length >= DEBUG_WORKBENCH_LIMITS.breakpointsPerWorkspace) {
          throw new Error(`A workspace can have at most ${DEBUG_WORKBENCH_LIMITS.breakpointsPerWorkspace} breakpoints.`);
        }
        state.breakpoints.push({ path, line: parsed.line });
      }
      persist(state);
      publishNow(state);
      await syncFile(state, path);
    },
    async setBreakpointCondition(request) {
      const parsed = parseDebugWorkbenchRequest(debugBreakpointConditionRequestSchema, request, "breakpoint condition");
      const state = await workspaceState(parsed.workspace);
      const path = requireBreakpointPath(parsed.workspace, parsed.path);
      let breakpoint = state.breakpoints.find((entry) => entry.path === path && entry.line === parsed.line);
      if (!breakpoint) {
        breakpoint = { path, line: parsed.line };
        state.breakpoints.push(breakpoint);
      }
      const condition = parsed.condition.trim();
      if (condition) breakpoint.condition = condition;
      else delete breakpoint.condition;
      persist(state);
      publishNow(state);
      await syncFile(state, path);
    },
    async removeBreakpoint(request) {
      const parsed = parseDebugWorkbenchRequest(debugBreakpointTargetSchema, request, "breakpoint request");
      const state = await workspaceState(parsed.workspace);
      const path = resolve(parsed.workspace.workspacePath, parsed.path);
      const before = state.breakpoints.length;
      state.breakpoints = state.breakpoints.filter((entry) => !(entry.path === path && entry.line === parsed.line));
      if (state.breakpoints.length === before) return;
      persist(state);
      publishNow(state);
      await syncFile(state, path);
    },
    async clearBreakpoints(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      const state = await workspaceState(parsed.workspace);
      const paths = [...new Set(state.breakpoints.map((entry) => entry.path))];
      state.breakpoints = [];
      persist(state);
      publishNow(state);
      for (const path of paths) await syncFile(state, path);
    },
    async launch(request) {
      return service.launchValidated(parseDebugWorkbenchRequest(debugLaunchRequestSchema, request, "launch request"));
    },
    async launchValidated(request) {
      const state = await workspaceState(request.workspace);
      return startSession(state, request.workspace, { kind: "launch", request });
    },
    async attach(request) {
      const parsed = parseDebugWorkbenchRequest(debugAttachRequestSchema, request, "attach request");
      const state = await workspaceState(parsed.workspace);
      return startSession(state, parsed.workspace, { kind: "attach", request: parsed });
    },
    async control(request) {
      const parsed = parseDebugWorkbenchRequest(debugControlRequestSchema, request, "debug command");
      const state = await workspaceState(parsed.workspace);
      await requireSession(state, parsed.sessionId).control(parsed.action, parsed.threadId);
    },
    async stop(request) {
      const parsed = parseDebugWorkbenchRequest(debugSessionRequestSchema, request, "stop request");
      const state = await workspaceState(parsed.workspace);
      const session = requireSession(state, parsed.sessionId);
      await session.end();
      publishNow(state);
    },
    async scopes(request) {
      const parsed = parseDebugWorkbenchRequest(debugScopesRequestSchema, request, "scopes request");
      const state = await workspaceState(parsed.workspace);
      return requireSession(state, parsed.sessionId).scopes(parsed.frameId);
    },
    async variables(request) {
      const parsed = parseDebugWorkbenchRequest(debugVariablesRequestSchema, request, "variables request");
      const state = await workspaceState(parsed.workspace);
      return requireSession(state, parsed.sessionId).variables(parsed.variablesReference);
    },
    async evaluate(request) {
      const parsed = parseDebugWorkbenchRequest(debugEvaluateRequestSchema, request, "evaluate request");
      const state = await workspaceState(parsed.workspace);
      return requireSession(state, parsed.sessionId).evaluate(parsed.expression, parsed.frameId, parsed.context ?? "repl");
    },
    async clearEnded(request) {
      const parsed = parseDebugWorkbenchRequest(debugWorkspaceRequestSchema, request, "workspace request");
      const state = await workspaceState(parsed.workspace);
      if (state.session && !state.session.live) {
        state.session = null;
        publishNow(state);
      }
    },
    disposeAll() {
      void service.disposeAllAndWait();
    },
    async disposeAllAndWait() {
      await Promise.all([...workspaces.values()].map((state) => state.session?.end()));
      await store.flush();
      for (const state of workspaces.values()) {
        if (state.publishTimer) clearTimeout(state.publishTimer);
        state.emitter.dispose();
      }
    },
  };
  return service;
}

