// DebugToolPort for one app session: owns the session tree and the breakpoint set
// (specs/debugging.md). Every action runs against a deadline; nothing waits forever.

import { stat } from "node:fs/promises";
import type {
  DebugAdapterInfo,
  DebugAttachRequest,
  DebugBreakpointItem,
  DebugBreakpointRequest,
  DebugFailureCode,
  DebugLaunchRequest,
  DebugOperationOptions,
  DebugResult,
  DebugResumeKind,
  DebugResumeOutcome,
  DebugSandboxRequest,
  DebugSessionSelector,
  DebugSessionSummary,
  DebugSnapshot,
  DebugToolPort,
  Logger,
} from "@orvlet/contracts";
import { ExecutableLocator } from "../lsp/builtin-servers.js";
import {
  mergeDapLayers,
  selectAttachAdapter,
  selectLaunchAdapter,
  toAdapterInfo,
  type DapAdapterSpec,
} from "./adapters.js";
import { BreakpointSet, BreakpointUnsupportedError } from "./breakpoints.js";
import { projectDapConfigPath, readDapConfigFile } from "./config.js";
import { DapCancelledError, DapClosedError, DapRequestError, DapTimeoutError } from "./connection.js";
import { DebugInspector } from "./inspect.js";
import type { DapSession } from "./session.js";
import { attachPlan, launchArguments, type AttachTarget } from "./start-args.js";
import { readStopDetails } from "./stop-details.js";
import { SessionTree } from "./tree.js";

export const DEFAULT_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
const IDLE_SWEEP_MS = 30_000;
const FIRST_STOP_WAIT_MS = 5_000;
const DETAILS_GRACE_MS = 3_000;
const EXIT_SETTLE_MS = 1_000;
export const ACTION_OUTPUT_BYTES = 4 * 1024;

export class DebugActionError extends Error {
  override name = "DebugActionError";
  constructor(
    readonly code: DebugFailureCode,
    message: string,
  ) {
    super(message);
  }
}

export interface DebugSessionManagerOptions {
  adapters: readonly DapAdapterSpec[];
  env: NodeJS.ProcessEnv;
  logger?: Logger;
  idleTimeoutMs?: number;
  firstStopWaitMs?: number;
}

const liveManagers = new Set<DebugSessionManager>();
let exitHookInstalled = false;

export class DebugSessionManager implements DebugToolPort {
  private readonly breakpoints = new BreakpointSet();
  private readonly tree: SessionTree;
  private readonly inspector: DebugInspector;
  private readonly locator: ExecutableLocator;
  private lastActivity = Date.now();
  private sweepTimer: NodeJS.Timeout | undefined;
  private starting = false;
  private released = false;

  constructor(private readonly options: DebugSessionManagerOptions) {
    this.tree = new SessionTree((session, deadline, signal) => this.breakpoints.sendAll(session, deadline, signal), options.logger);
    this.inspector = new DebugInspector(this.tree, (code, message) => new DebugActionError(code, message));
    this.locator = new ExecutableLocator(options.env);
    liveManagers.add(this);
    installExitHook();
  }

  availableAdapters(): readonly DebugAdapterInfo[] {
    return this.options.adapters.map(toAdapterInfo);
  }

  launch(request: DebugLaunchRequest, options: DebugOperationOptions): Promise<DebugResult<DebugSnapshot>> {
    return this.run(options, async (deadline, signal) => {
      const program = await programKind(request.program);
      const adapters = await this.adaptersFor(request.workspaceRoot);
      const adapter = selectLaunchAdapter(adapters, { path: request.program, kind: program }, request.adapter);
      if (typeof adapter === "string") throw new DebugActionError("no_adapter", adapter);
      const args = launchArguments(adapter, {
        program: request.program,
        args: request.args ?? [],
        cwd: request.cwd,
        stopOnEntry: request.stopOnEntry ?? this.breakpoints.size === 0,
      });
      return this.start(adapter, "launch", args, request, deadline, signal);
    });
  }

  attach(request: DebugAttachRequest, options: DebugOperationOptions): Promise<DebugResult<DebugSnapshot>> {
    return this.run(options, async (deadline, signal) => {
      const target: AttachTarget | undefined =
        request.pid !== undefined
          ? { pid: request.pid }
          : request.host !== undefined && request.port !== undefined
            ? { host: request.host, port: request.port }
            : undefined;
      if (!target) throw new DebugActionError("invalid_request", "attach needs pid, or host and port.");
      const adapters = await this.adaptersFor(request.workspaceRoot);
      const adapter = selectAttachAdapter(adapters, request.adapter);
      if (typeof adapter === "string") throw new DebugActionError("no_adapter", adapter);
      const plan = attachPlan(adapter, target, request.cwd);
      const direct = plan.direct && "host" in target ? { host: target.host, port: target.port } : undefined;
      return this.start(adapter, "attach", plan.args, { ...request, ...(direct ? { direct } : {}) }, deadline, signal);
    });
  }

  setBreakpoint(request: DebugBreakpointRequest, options: DebugOperationOptions): Promise<DebugResult<DebugBreakpointItem[]>> {
    return this.run(options, async (deadline, signal) => {
      const live = this.tree.all().filter((session) => session.live);
      for (const session of live) this.breakpoints.assertSupported(session, request);
      if (!this.breakpoints.add(request)) {
        throw new DebugActionError("invalid_request", "At most 200 breakpoints can be set; remove some first.");
      }
      for (const session of live) await this.breakpoints.sendAffected(session, request, deadline, signal);
      return this.breakpoints.list();
    });
  }

  removeBreakpoint(request: DebugBreakpointRequest, options: DebugOperationOptions): Promise<DebugResult<DebugBreakpointItem[]>> {
    return this.run(options, async (deadline, signal) => {
      if (!this.breakpoints.remove(request)) {
        throw new DebugActionError("invalid_request", "No such breakpoint is set.");
      }
      for (const session of this.tree.all().filter((candidate) => candidate.live)) {
        await this.breakpoints.sendAffected(session, request, deadline, signal);
      }
      return this.breakpoints.list();
    });
  }

  resume(
    request: DebugSessionSelector & { kind: DebugResumeKind; threadId?: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<DebugResumeOutcome>> {
    return this.run(options, (deadline, signal) =>
      this.inspector.resume(request, deadline, signal, (outcome, session, mark) =>
        this.snapshot(outcome, session, mark, deadline, signal),
      ),
    );
  }

  pause(request: DebugSessionSelector & { threadId?: number }, options: DebugOperationOptions): Promise<DebugResult<DebugResumeOutcome>> {
    return this.run(options, (deadline, signal) =>
      this.inspector.pause(request, deadline, signal, (outcome, session, mark) =>
        this.snapshot(outcome, session, mark, deadline, signal),
      ),
    );
  }

  threads(request: DebugSessionSelector, options: DebugOperationOptions) {
    return this.run(options, (deadline, signal) => this.inspector.threads(request, deadline, signal));
  }

  stackTrace(request: DebugSessionSelector & { threadId?: number; levels: number }, options: DebugOperationOptions) {
    return this.run(options, (deadline, signal) => this.inspector.stackTrace(request, deadline, signal));
  }

  scopes(request: DebugSessionSelector & { frameId?: number }, options: DebugOperationOptions) {
    return this.run(options, (deadline, signal) => this.inspector.scopes(request, deadline, signal));
  }

  variables(request: DebugSessionSelector & { variablesReference: number }, options: DebugOperationOptions) {
    return this.run(options, (deadline, signal) => this.inspector.variables(request, deadline, signal));
  }

  evaluate(request: DebugSessionSelector & { expression: string; frameId?: number }, options: DebugOperationOptions) {
    return this.run(options, (deadline, signal) => this.inspector.evaluate(request, deadline, signal));
  }

  output(request: DebugSessionSelector): DebugResult<{ session: DebugSessionSummary; text: string; dropped: boolean }> {
    this.touch();
    const session = this.tree.select(request.sessionId);
    if (!session) return failed("no_session", noSessionMessage(request.sessionId));
    return { status: "ok", value: { session: session.summary(), ...session.readNewOutput() } };
  }

  terminate(options: DebugOperationOptions): Promise<DebugResult<DebugSessionSummary[]>> {
    return this.run(options, async () => {
      if (!this.tree.root) throw new DebugActionError("no_session", "No debug session to terminate.");
      const sessions = this.tree.all();
      await this.tree.dispose();
      return sessions.map((session) => session.summary());
    });
  }

  sessions(): DebugSessionSummary[] {
    this.touch();
    return this.tree.all().map((session) => session.summary());
  }

  describe(request: DebugSessionSelector): DebugSessionSummary | undefined {
    return this.tree.select(request.sessionId)?.summary();
  }

  /** Ends every session; called when the app session closes. */
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = undefined;
    liveManagers.delete(this);
    await this.tree.dispose();
  }

  killNow(): void {
    this.tree.killNow();
  }

  private async start(
    adapter: DapAdapterSpec,
    startKind: "launch" | "attach",
    args: Record<string, unknown>,
    request: (DebugLaunchRequest | DebugAttachRequest) & { direct?: { host: string; port: number } },
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<DebugSnapshot> {
    const root = this.tree.root;
    if (root?.live || this.starting) {
      throw new DebugActionError(
        "busy",
        root ? `Debug session ${root.id} (${root.adapter.name}) is still active. Terminate it before starting another.` : "A debug session is starting.",
      );
    }
    this.starting = true;
    try {
      await this.tree.dispose();
      const sandbox = await this.sandboxFor(request.sandbox);
      const session = await this.tree.openRoot({
        adapter,
        startKind,
        cwd: request.cwd,
        env: this.options.env,
        ...(sandbox ? { sandbox } : {}),
        ...("program" in request ? { program: request.program } : {}),
        ...(request.direct ? { direct: request.direct } : {}),
        deadline,
        ...(signal ? { signal } : {}),
      });
      const since = this.tree.seq;
      const mark = session.outputMark;
      try {
        this.throwIfReleased();
        await session.start(args, (target, until, abort) => this.breakpoints.sendAll(target, until, abort), deadline, signal);
        const firstStop = Math.min(deadline, Date.now() + (this.options.firstStopWaitMs ?? FIRST_STOP_WAIT_MS));
        const outcome = await this.tree.waitForOutcome(since, firstStop, signal);
        // release() may have run while the adapter was starting; it only ended the sessions that
        // existed then, so this one must not outlive the released manager.
        this.throwIfReleased();
        this.ensureSweep();
        return await this.snapshot(outcome, session, mark, deadline, signal);
      } catch (error) {
        const reason = session.endMessage;
        const tail = session.process?.stderr.trim();
        const stderr = tail && !reason?.includes(tail) ? tail : undefined;
        await this.tree.dispose();
        if (error instanceof DapCancelledError || (this.released && error instanceof DebugActionError)) throw error;
        const details = [messageOf(error), reason, stderr ? `Adapter output:\n${stderr}` : undefined, startHint(adapter, error)]
          .filter((part, index, parts): part is string => Boolean(part) && parts.indexOf(part) === index);
        throw new DebugActionError(error instanceof DapTimeoutError ? "timeout" : "adapter_error", details.join("\n"));
      }
    } finally {
      this.starting = false;
    }
  }

  private async snapshot(
    outcome: "stopped" | "terminated" | "running",
    session: DapSession,
    mark: number,
    deadline: number,
    signal: AbortSignal | undefined,
  ): Promise<DebugResumeOutcome> {
    const target = outcome === "stopped" ? (this.tree.stoppedSession() ?? session) : (this.tree.root ?? session);
    if (outcome === "terminated") await target.settle(EXIT_SETTLE_MS);
    const result: DebugResumeOutcome = { outcome, session: target.summary() };
    if (target.state === "stopped") {
      try {
        result.details = await readStopDetails(target, Math.max(deadline, Date.now() + DETAILS_GRACE_MS), signal);
        result.session = target.summary();
      } catch (error) {
        result.detailsError = messageOf(error);
      }
    }
    const output = session.outputSince(mark, ACTION_OUTPUT_BYTES);
    if (output) result.output = output;
    return result;
  }

  private async adaptersFor(workspaceRoot: string): Promise<DapAdapterSpec[]> {
    const project = await readDapConfigFile(projectDapConfigPath(workspaceRoot), "project");
    const merged = await mergeDapLayers(this.options.adapters, project.layer ? [project.layer] : [], this.locator);
    for (const warning of [...project.warnings, ...merged.warnings]) {
      this.options.logger?.warn("Debug adapter configuration warning", { event: "dap.config.warning", module: "adapters.dap", warning });
    }
    return merged.adapters;
  }

  private async sandboxFor(sandbox: DebugSandboxRequest | undefined) {
    if (!sandbox || sandbox.enforcement !== "bubblewrap") return sandbox;
    const bubblewrapPath = await this.locator.find("bwrap");
    if (!bubblewrapPath) {
      throw new DebugActionError("adapter_error", "The command sandbox needs bubblewrap (bwrap), which was not found; the debugger was not started.");
    }
    return { ...sandbox, bubblewrapPath };
  }

  private async run<T>(
    options: DebugOperationOptions,
    action: (deadline: number, signal: AbortSignal | undefined) => Promise<T>,
  ): Promise<DebugResult<T>> {
    this.touch();
    if (this.released) return failed("no_session", "Debugging is no longer available in this session.");
    try {
      return { status: "ok", value: await action(Date.now() + options.timeoutMs, options.signal) };
    } catch (error) {
      return toFailure(error);
    } finally {
      this.touch();
    }
  }

  private throwIfReleased(): void {
    if (this.released) throw new DebugActionError("no_session", "Debugging is no longer available in this session.");
  }

  private touch(): void {
    this.lastActivity = Date.now();
  }

  private ensureSweep(): void {
    if (this.sweepTimer || this.released) return;
    const idleMs = this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    this.sweepTimer = setInterval(() => {
      if (!this.tree.root || Date.now() - this.lastActivity < idleMs) return;
      this.options.logger?.info("Ending an idle debug session", { event: "dap.session.idle", module: "adapters.dap" });
      void this.tree.dispose();
    }, Math.min(IDLE_SWEEP_MS, idleMs));
    this.sweepTimer.unref?.();
  }
}

/** Explains the known reason a start can hang: macOS asks before a debugger may control a process. */
function startHint(adapter: DapAdapterSpec, error: unknown): string | undefined {
  if (adapter.kind !== "lldb" || process.platform !== "darwin" || !(error instanceof DapTimeoutError)) return undefined;
  return "On macOS, lldb must be allowed to debug processes. Approve the Developer Tools Access prompt, or ask the user to enable debugging with `sudo DevToolsSecurity -enable` (it needs an administrator).";
}

async function programKind(program: string): Promise<"file" | "directory"> {
  try {
    const info = await stat(program);
    if (info.isDirectory()) return "directory";
    if (info.isFile()) return "file";
  } catch {
    // Reported below.
  }
  throw new DebugActionError("invalid_request", `Program not found: ${program}`);
}

function failed(code: DebugFailureCode, message: string): { status: "failed"; code: DebugFailureCode; message: string } {
  return { status: "failed", code, message };
}

export function noSessionMessage(sessionId?: string): string {
  return sessionId === undefined
    ? "No debug session. Start one with action launch or attach."
    : `No debug session ${sessionId}. Use action sessions to list them.`;
}

function toFailure(error: unknown): { status: "failed"; code: DebugFailureCode; message: string } {
  if (error instanceof DebugActionError) return failed(error.code, error.message);
  if (error instanceof BreakpointUnsupportedError) return failed("unsupported", error.message);
  if (error instanceof DapCancelledError) return failed("cancelled", error.message);
  if (error instanceof DapTimeoutError) return failed("timeout", error.message);
  if (error instanceof DapRequestError) return failed("adapter_error", `${error.command} failed: ${error.message}`);
  if (error instanceof DapClosedError) return failed("adapter_error", error.message);
  return failed("adapter_error", messageOf(error));
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once("exit", () => {
    for (const manager of liveManagers) manager.killNow();
  });
}
