// ============================================================
// DebugToolPort - the only surface core uses to reach debug adapters (specs/debugging.md)
// ============================================================

export interface DebugOperationOptions {
  signal?: AbortSignal;
  /** Time left for the whole action, in milliseconds. */
  timeoutMs: number;
}

/** Command sandbox that the adapter process (and the program it starts) must run in. */
export interface DebugSandboxRequest {
  enforcement: "seatbelt" | "bubblewrap";
  mode: "read-only" | "workspace-write";
  network: "on" | "off";
  workspaceRoot: string;
  /** The project's additional folders (specs/multi-folder-projects.md). */
  additionalWorkspaceRoots?: readonly string[];
  extraWritableRoots?: readonly string[];
}

export interface DebugAdapterInfo {
  name: string;
  command: string;
  transport: "stdio" | "tcp";
  source: "builtin" | "user";
}

export type DebugSessionState = "starting" | "running" | "stopped" | "terminated";

export interface DebugStopLocation {
  reason: string;
  description?: string;
  threadId?: number;
  frameId?: number;
  frameName?: string;
  /** Absolute path of the source, when the adapter reports one. */
  path?: string;
  line?: number;
  column?: number;
}

export interface DebugSessionSummary {
  id: string;
  adapter: string;
  parentId?: string;
  childIds: string[];
  state: DebugSessionState;
  request: "launch" | "attach";
  program?: string;
  stop?: DebugStopLocation;
  exitCode?: number;
  /** Why the session ended, when the adapter exited on its own. */
  endMessage?: string;
}

export interface DebugFrame {
  id: number;
  name: string;
  path?: string;
  line: number;
  column: number;
}

export interface DebugScope {
  name: string;
  variablesReference: number;
  expensive: boolean;
}

export interface DebugVariable {
  name: string;
  value: string;
  type?: string;
  /** Non-zero when the variable has children. */
  variablesReference: number;
}

export interface DebugThread {
  id: number;
  name: string;
}

export interface DebugBreakpointItem {
  kind: "source" | "function";
  path?: string;
  line?: number;
  functionName?: string;
  condition?: string;
  hitCondition?: string;
  /** False while no live session confirmed it (pending, or rejected by the adapter). */
  verified: boolean;
  /** Line the adapter actually bound the breakpoint to, when different. */
  boundLine?: number;
  message?: string;
}

/** What the result shows after a stop: top frames and the top frame's first inexpensive scope. */
export interface DebugStopDetails {
  frames: DebugFrame[];
  scopeName?: string;
  variables: DebugVariable[];
}

export interface DebugSnapshot {
  session: DebugSessionSummary;
  details?: DebugStopDetails;
  /** Why the stop details could not be read (the stop itself is still reported). */
  detailsError?: string;
  /** Program output that arrived during this action (bounded). */
  output?: string;
}

export interface DebugResumeOutcome extends DebugSnapshot {
  /** `running`: neither a stop nor the end happened before the deadline. */
  outcome: "stopped" | "terminated" | "running";
}

export type DebugFailureCode =
  | "no_session"
  | "no_adapter"
  | "invalid_request"
  | "unsupported"
  | "busy"
  | "adapter_error"
  | "timeout"
  | "cancelled";

export type DebugResult<T> =
  | { status: "ok"; value: T }
  | { status: "failed"; code: DebugFailureCode; message: string };

export interface DebugLaunchRequest {
  program: string;
  args?: readonly string[];
  cwd: string;
  adapter?: string;
  stopOnEntry?: boolean;
  workspaceRoot: string;
  sandbox?: DebugSandboxRequest;
}

export interface DebugAttachRequest {
  pid?: number;
  host?: string;
  port?: number;
  cwd: string;
  adapter?: string;
  workspaceRoot: string;
  sandbox?: DebugSandboxRequest;
}

export interface DebugBreakpointRequest {
  path?: string;
  line?: number;
  functionName?: string;
  condition?: string;
  hitCondition?: string;
}

export type DebugResumeKind = "continue" | "next" | "stepIn" | "stepOut";

export interface DebugSessionSelector {
  sessionId?: string;
}

export interface DebugToolPort {
  /** Adapters detected at session start (built-in and user file). */
  availableAdapters(): readonly DebugAdapterInfo[];
  launch(request: DebugLaunchRequest, options: DebugOperationOptions): Promise<DebugResult<DebugSnapshot>>;
  attach(request: DebugAttachRequest, options: DebugOperationOptions): Promise<DebugResult<DebugSnapshot>>;
  setBreakpoint(
    request: DebugBreakpointRequest,
    options: DebugOperationOptions,
  ): Promise<DebugResult<DebugBreakpointItem[]>>;
  removeBreakpoint(
    request: DebugBreakpointRequest,
    options: DebugOperationOptions,
  ): Promise<DebugResult<DebugBreakpointItem[]>>;
  resume(
    request: DebugSessionSelector & { kind: DebugResumeKind; threadId?: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<DebugResumeOutcome>>;
  pause(
    request: DebugSessionSelector & { threadId?: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<DebugResumeOutcome>>;
  threads(request: DebugSessionSelector, options: DebugOperationOptions): Promise<DebugResult<DebugThread[]>>;
  stackTrace(
    request: DebugSessionSelector & { threadId?: number; levels: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<{ threadId: number; frames: DebugFrame[]; totalFrames?: number }>>;
  scopes(
    request: DebugSessionSelector & { frameId?: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<{ frameId: number; scopes: DebugScope[] }>>;
  variables(
    request: DebugSessionSelector & { variablesReference: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<DebugVariable[]>>;
  evaluate(
    request: DebugSessionSelector & { expression: string; frameId?: number },
    options: DebugOperationOptions,
  ): Promise<DebugResult<{ result: string; type?: string; variablesReference: number }>>;
  /** Output received since the previous call, plus whether older text was dropped. */
  output(request: DebugSessionSelector): DebugResult<{ session: DebugSessionSummary; text: string; dropped: boolean }>;
  terminate(options: DebugOperationOptions): Promise<DebugResult<DebugSessionSummary[]>>;
  sessions(): DebugSessionSummary[];
  /** Summary of the session a selector resolves to (for result headers). */
  describe(request: DebugSessionSelector): DebugSessionSummary | undefined;
}
