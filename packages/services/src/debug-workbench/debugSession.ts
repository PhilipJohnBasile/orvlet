// One user debug session of the workbench (specs/debug-workbench.md, "Session lifecycle"): the
// handshake, the state the pane shows, and the requests it can make. It owns its DAP client and
// endpoint; the service owns the session.
import {
  DEBUG_WORKBENCH_LIMITS,
  type DebugAdapterName,
  type DebugControlAction,
  type DebugEvaluateResult,
  type DebugFrame,
  type DebugScope,
  type DebugSessionSnapshot,
  type DebugSessionState,
  type DebugVariable,
} from "@orvlet/shared/debug-workbench";
import { DapClient, type DapEndpoint } from "./dapClient.js";
import { TextRing } from "./processGroup.js";

const INITIALIZED_TIMEOUT_MS = 10_000;
const START_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 10_000;
const END_REQUEST_MS = 1_500;

export interface SessionBreakpointInput {
  line: number;
  condition?: string;
}

export interface SessionBreakpointResult {
  verified: boolean;
  line?: number;
  message?: string;
  id?: number;
}

export interface WorkbenchSessionInit {
  id: string;
  adapter: DebugAdapterName;
  kind: "launch" | "attach";
  label: string;
  endpoint: DapEndpoint;
  /** Called after every visible change. */
  onChange(): void;
  /** Maps an adapter's path (often the real path) back to the workspace's spelling. */
  mapPath?(path: string): string;
  /** An adapter `breakpoint` event (verified state changed). */
  onBreakpointEvent(update: { id: number; verified: boolean; line?: number; message?: string }): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function cutValue(text: string): string {
  return text.length > DEBUG_WORKBENCH_LIMITS.valueChars ? `${text.slice(0, DEBUG_WORKBENCH_LIMITS.valueChars)}…` : text;
}

export class WorkbenchDebugSession {
  readonly id: string;
  readonly adapter: DebugAdapterName;
  readonly kind: "launch" | "attach";
  readonly label: string;
  readonly startedAt = Date.now();
  private readonly client: DapClient;
  private readonly endpoint: DapEndpoint;
  private capabilities: Record<string, unknown> = {};
  private stateValue: DebugSessionState = "starting";
  private stop: DebugSessionSnapshot["stop"];
  private threads: DebugSessionSnapshot["threads"] = [];
  private frames: DebugFrame[] = [];
  private readonly output = new TextRing(DEBUG_WORKBENCH_LIMITS.outputRingChars);
  private exitCode: number | undefined;
  private endMessage: string | undefined;
  private ending: Promise<void> | null = null;
  /** Increases with every stop so a slow stack fetch of an older stop is dropped. */
  private stopGeneration = 0;

  constructor(private readonly init: WorkbenchSessionInit) {
    this.id = init.id;
    this.adapter = init.adapter;
    this.kind = init.kind;
    this.label = init.label;
    this.endpoint = init.endpoint;
    this.client = new DapClient(init.endpoint);
    this.client.onEvent((event, body) => this.handleEvent(event, body));
    this.client.onClose((reason) => {
      if (this.stateValue !== "ended") {
        this.endMessage ??= reason;
        this.markEnded();
      }
    });
  }

  get state(): DebugSessionState {
    return this.stateValue;
  }

  get live(): boolean {
    return this.stateValue !== "ended";
  }

  snapshot(): DebugSessionSnapshot {
    return {
      id: this.id,
      adapter: this.adapter,
      kind: this.kind,
      owner: "user",
      label: this.label,
      state: this.stateValue,
      ...(this.stop ? { stop: this.stop } : {}),
      threads: this.threads,
      frames: this.frames.slice(0, DEBUG_WORKBENCH_LIMITS.snapshotFrames),
      output: this.output.toString(),
      outputDropped: this.output.dropped,
      ...(this.exitCode !== undefined ? { exitCode: this.exitCode } : {}),
      ...(this.endMessage ? { endMessage: this.endMessage } : {}),
      startedAt: this.startedAt,
    };
  }

  /**
   * initialize → launch/attach (not awaited) → initialized → breakpoints → configurationDone →
   * launch/attach response. Throws with the adapter's message; the caller ends the session then.
   */
  async start(
    startArgs: Record<string, unknown>,
    adapterId: string,
    breakpoints: ReadonlyMap<string, readonly SessionBreakpointInput[]>,
    onBreakpointResults: (path: string, results: SessionBreakpointResult[]) => void,
  ): Promise<void> {
    this.capabilities = await this.client.request(
      "initialize",
      {
        clientID: "orvlet-desktop",
        clientName: "Orvlet",
        adapterID: adapterId,
        linesStartAt1: true,
        columnsStartAt1: true,
        pathFormat: "path",
        supportsVariableType: true,
        supportsRunInTerminalRequest: false,
        supportsStartDebuggingRequest: false,
        locale: "en",
      },
      REQUEST_TIMEOUT_MS,
    );
    const initialized = this.client.waitForEvent("initialized", INITIALIZED_TIMEOUT_MS);
    const started = this.client.request(this.kind, startArgs, START_TIMEOUT_MS);
    started.catch(() => undefined);
    // A start failure must surface even while waiting for `initialized`.
    const first = await Promise.race([
      initialized.then((body) => ({ kind: "initialized" as const, body })),
      started.then(
        () => ({ kind: "started" as const }),
        (error: unknown) => ({ kind: "failed" as const, error }),
      ),
    ]);
    if (first.kind === "failed") throw first.error;
    // Some adapters answer the start request before `initialized`.
    const initializedBody = first.kind === "initialized" ? first.body : await initialized;
    if (initializedBody === null) {
      if (this.client.closed) throw new Error(this.endMessage ?? "The debug adapter stopped during start.");
      throw new Error("The debug adapter did not finish starting within 10 s.");
    }
    for (const [path, list] of breakpoints) {
      if (list.length === 0) continue;
      onBreakpointResults(path, await this.sendBreakpoints(path, list));
    }
    if (this.capabilities.supportsConfigurationDoneRequest === true) {
      await this.client.request("configurationDone", {}, REQUEST_TIMEOUT_MS);
    }
    await started;
    if (this.stateValue === "starting") this.stateValue = "running";
    this.init.onChange();
  }

  async sendBreakpoints(path: string, list: readonly SessionBreakpointInput[]): Promise<SessionBreakpointResult[]> {
    const body = await this.client.request(
      "setBreakpoints",
      {
        source: { path, name: path.split("/").pop() },
        breakpoints: list.map((entry) => ({ line: entry.line, ...(entry.condition ? { condition: entry.condition } : {}) })),
        lines: list.map((entry) => entry.line),
      },
      REQUEST_TIMEOUT_MS,
    );
    const results = Array.isArray(body.breakpoints) ? body.breakpoints.filter(isRecord) : [];
    return list.map((_entry, index) => {
      const result = results[index] ?? {};
      return {
        verified: result.verified === true,
        ...(typeof result.line === "number" ? { line: result.line } : {}),
        ...(typeof result.message === "string" ? { message: result.message } : {}),
        ...(typeof result.id === "number" ? { id: result.id } : {}),
      };
    });
  }

  async control(action: DebugControlAction, threadId?: number): Promise<void> {
    const thread = threadId ?? this.stop?.threadId ?? this.threads[0]?.id ?? 1;
    if (action === "pause") {
      if (this.stateValue !== "running") throw new Error("The program is not running.");
      await this.client.request("pause", { threadId: thread }, REQUEST_TIMEOUT_MS);
      return;
    }
    if (this.stateValue !== "stopped") throw new Error("The program is not paused.");
    const command = { continue: "continue", stepOver: "next", stepIn: "stepIn", stepOut: "stepOut" }[action];
    await this.client.request(command, { threadId: thread }, REQUEST_TIMEOUT_MS);
    // Adapters do not always send `continued` for their own resume.
    if (this.stateValue === "stopped") {
      this.stateValue = "running";
      this.stop = undefined;
      this.frames = [];
      this.init.onChange();
    }
  }

  async scopes(frameId: number): Promise<DebugScope[]> {
    this.requireStopped();
    const body = await this.client.request("scopes", { frameId }, REQUEST_TIMEOUT_MS);
    const scopes = Array.isArray(body.scopes) ? body.scopes.filter(isRecord) : [];
    return scopes.map((scope) => ({
      name: String(scope.name ?? "Scope"),
      variablesReference: typeof scope.variablesReference === "number" ? scope.variablesReference : 0,
      ...(scope.expensive === true ? { expensive: true } : {}),
    }));
  }

  async variables(variablesReference: number): Promise<DebugVariable[]> {
    this.requireStopped();
    const body = await this.client.request("variables", { variablesReference }, REQUEST_TIMEOUT_MS);
    const variables = Array.isArray(body.variables) ? body.variables.filter(isRecord) : [];
    return variables.slice(0, DEBUG_WORKBENCH_LIMITS.variablesPerRequest).map((variable) => ({
      name: String(variable.name ?? "?"),
      value: cutValue(String(variable.value ?? "")),
      ...(typeof variable.type === "string" && variable.type ? { type: variable.type } : {}),
      variablesReference: typeof variable.variablesReference === "number" ? variable.variablesReference : 0,
    }));
  }

  async evaluate(expression: string, frameId: number | undefined, context: "watch" | "repl" | "hover"): Promise<DebugEvaluateResult> {
    if (!this.live) throw new Error("That debug session has ended.");
    const body = await this.client.request(
      "evaluate",
      { expression, context, ...(frameId !== undefined && this.stateValue === "stopped" ? { frameId } : {}) },
      REQUEST_TIMEOUT_MS,
    );
    return {
      result: cutValue(String(body.result ?? "")),
      ...(typeof body.type === "string" && body.type ? { type: body.type } : {}),
      variablesReference: typeof body.variablesReference === "number" ? body.variablesReference : 0,
    };
  }

  /** Ends the session and its adapter (specs/debug-workbench.md, "Stop (user)"). Idempotent. */
  end(): Promise<void> {
    this.ending ??= (async () => {
      if (!this.client.closed && this.stateValue !== "ended") {
        if (this.kind === "launch" && this.capabilities.supportsTerminateRequest === true) {
          await this.client.request("terminate", {}, END_REQUEST_MS).catch(() => undefined);
        }
        await this.client.request("disconnect", { terminateDebuggee: this.kind === "launch" }, END_REQUEST_MS).catch(() => undefined);
      }
      await this.endpoint.dispose().catch(() => undefined);
      this.client.close("The debug session ended.");
      this.markEnded();
    })();
    return this.ending;
  }

  private requireStopped(): void {
    if (this.stateValue !== "stopped") throw new Error("The program is not paused.");
  }

  private markEnded(): void {
    if (this.stateValue === "ended") return;
    this.stateValue = "ended";
    this.stop = undefined;
    this.frames = [];
    this.init.onChange();
    // The adapter process has no further use.
    void this.endpoint.dispose().catch(() => undefined);
  }

  private handleEvent(event: string, body: Record<string, unknown>): void {
    switch (event) {
      case "stopped": {
        this.stateValue = "stopped";
        this.stop = {
          reason: typeof body.reason === "string" ? body.reason : "pause",
          ...(typeof body.description === "string" ? { description: body.description } : {}),
          ...(typeof body.threadId === "number" ? { threadId: body.threadId } : {}),
        };
        this.frames = [];
        const generation = ++this.stopGeneration;
        this.init.onChange();
        void this.loadStop(generation, typeof body.threadId === "number" ? body.threadId : undefined);
        return;
      }
      case "continued":
        if (this.stateValue === "ended") return;
        this.stateValue = "running";
        this.stop = undefined;
        this.frames = [];
        this.stopGeneration += 1;
        this.init.onChange();
        return;
      case "output": {
        if (body.category === "telemetry" || typeof body.output !== "string") return;
        this.output.append(body.output);
        this.init.onChange();
        return;
      }
      case "exited":
        if (typeof body.exitCode === "number") this.exitCode = body.exitCode;
        return;
      case "terminated":
        this.markEnded();
        return;
      case "breakpoint": {
        const breakpoint = isRecord(body.breakpoint) ? body.breakpoint : undefined;
        if (!breakpoint || typeof breakpoint.id !== "number") return;
        this.init.onBreakpointEvent({
          id: breakpoint.id,
          verified: breakpoint.verified === true,
          ...(typeof breakpoint.line === "number" ? { line: breakpoint.line } : {}),
          ...(typeof breakpoint.message === "string" ? { message: breakpoint.message } : {}),
        });
        return;
      }
      default:
        return;
    }
  }

  /** Threads and the stopped thread's stack, published with the stop. */
  private async loadStop(generation: number, threadId: number | undefined): Promise<void> {
    try {
      const threadsBody = await this.client.request("threads", undefined, REQUEST_TIMEOUT_MS);
      const threads = (Array.isArray(threadsBody.threads) ? threadsBody.threads.filter(isRecord) : []).map((thread) => ({
        id: typeof thread.id === "number" ? thread.id : 0,
        name: String(thread.name ?? "Thread"),
      }));
      const thread = threadId ?? threads[0]?.id;
      if (generation !== this.stopGeneration) return;
      this.threads = threads;
      if (thread === undefined) return;
      if (this.stop && this.stop.threadId === undefined) this.stop = { ...this.stop, threadId: thread };
      const stackBody = await this.client.request("stackTrace", { threadId: thread, startFrame: 0, levels: DEBUG_WORKBENCH_LIMITS.snapshotFrames }, REQUEST_TIMEOUT_MS);
      if (generation !== this.stopGeneration) return;
      const frames = Array.isArray(stackBody.stackFrames) ? stackBody.stackFrames.filter(isRecord) : [];
      this.frames = frames.map((frame) => {
        const source = isRecord(frame.source) ? frame.source : {};
        return {
          id: typeof frame.id === "number" ? frame.id : 0,
          name: String(frame.name ?? "(anonymous)"),
          ...(typeof source.path === "string" ? { path: this.init.mapPath?.(source.path) ?? source.path } : {}),
          line: typeof frame.line === "number" ? frame.line : 0,
          column: typeof frame.column === "number" ? frame.column : 0,
          ...(frame.presentationHint === "subtle" || source.presentationHint === "deemphasize" ? { subtle: true } : {}),
        };
      });
    } catch (error) {
      if (generation !== this.stopGeneration) return;
      this.output.append(`(Could not read the call stack: ${error instanceof Error ? error.message : String(error)})\n`);
    }
    this.init.onChange();
  }
}
