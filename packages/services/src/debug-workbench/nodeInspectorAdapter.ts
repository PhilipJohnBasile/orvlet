/* oxlint-disable eslint(max-lines) -- One adapter: DAP requests mapped onto the inspector protocol, kept together so the mapping is readable. */
// The built-in Node debug adapter (specs/debug-workbench.md, "Adapters"): a small DAP
// implementation in the Local Host over Node's own inspector (Chrome DevTools Protocol on a loopback
// WebSocket). It launches `node --inspect-brk=127.0.0.1:0 <program>` in its own process group, or
// attaches to an inspector that is already listening on a loopback port. Nothing is downloaded.
import { realpath } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { DapEndpoint, DapMessage } from "./dapClient.js";
import { spawnGroupProcess, type GroupProcess } from "./processGroup.js";
import { assertAttachableNodeProcess, type ProcessInspector } from "./workbenchPolicy.js";

const CDP_TIMEOUT_MS = 10_000;
const INSPECTOR_URL_TIMEOUT_MS = 10_000;
const ATTACH_POLL_MS = 200;
const ENTRY_PAUSE_WAIT_MS = 5_000;
const ATTACH_WAIT_MS = 3_000;
const MAX_VARIABLES = 500;
const VALUE_CHARS = 4 * 1024;
const THREAD_ID = 1;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);
const BANNER_LINES = [/^Debugger listening on ws:\/\//u, /^For help, see: https:\/\/nodejs\.org/u, /^Debugger attached\.$/u, /^Waiting for the debugger to disconnect\.\.\.$/u];

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function cut(text: string): string {
  return text.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS)}…` : text;
}

function escapeRegex(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

/** Loopback host check for attach: the workbench makes no remote connections. */
export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host.trim().toLowerCase());
}

export class InspectorRedirectError extends Error {
  override name = "InspectorRedirectError";
}

const LOOPBACK_ALIASES = new Set(["127.0.0.1", "localhost", "::1", "[::1]"]);

/**
 * The WebSocket URL to connect to for an inspector listing on `host:port`: the listed URL must name
 * the same loopback host (or a loopback alias of it) and the same port; the connection then goes to
 * the requested host and port with the listed path. A listing that points elsewhere is refused.
 */
export function inspectorSocketUrl(listed: string, host: string, port: number): string {
  let url: URL;
  try {
    url = new URL(listed);
  } catch {
    throw new InspectorRedirectError("The inspector listed an invalid debugger address.");
  }
  const listedHost = url.hostname.toLowerCase();
  const listedPort = Number(url.port || (url.protocol === "wss:" ? 443 : 80));
  if (url.protocol !== "ws:" || !LOOPBACK_ALIASES.has(listedHost) || listedPort !== port || url.username || url.password) {
    throw new InspectorRedirectError(`The inspector on ${host}:${port} pointed to another address (${url.host}); it was not followed.`);
  }
  const requested = host.trim().toLowerCase();
  const hostPart = requested.includes(":") && !requested.startsWith("[") ? `[${requested}]` : requested;
  return `ws://${hostPart}:${port}${url.pathname}`;
}

/** Display text of a CDP RemoteObject. */
export function formatRemoteObject(remote: Json): string {
  const type = str(remote.type);
  const subtype = str(remote.subtype);
  if (type === "undefined") return "undefined";
  if (type === "string") return cut(JSON.stringify(remote.value ?? ""));
  if (type === "number" || type === "boolean" || type === "bigint" || type === "symbol") {
    return str(remote.unserializableValue) ?? str(remote.description) ?? String(remote.value);
  }
  if (type === "function") {
    const description = str(remote.description) ?? "function";
    const firstLine = description.split("\n", 1)[0] ?? description;
    return cut(`ƒ ${firstLine.replace(/\s*\{\s*$/u, "")}`);
  }
  if (subtype === "null") return "null";
  const preview = isRecord(remote.preview) ? remote.preview : undefined;
  if (preview && Array.isArray(preview.properties)) {
    const parts = preview.properties.filter(isRecord).map((property) => {
      const value = property.type === "string" ? JSON.stringify(property.value ?? "") : String(property.value ?? property.type);
      return subtype === "array" ? value : `${String(property.name)}: ${value}`;
    });
    const more = preview.overflow === true ? ", …" : "";
    if (subtype === "array") return cut(`[${parts.join(", ")}${more}]`);
    if (!subtype || subtype === "") {
      const className = str(remote.className);
      const prefix = className && className !== "Object" ? `${className} ` : "";
      return cut(`${prefix}{${parts.join(", ")}${more}}`);
    }
  }
  return cut(str(remote.description) ?? str(remote.className) ?? "object");
}

function remoteType(remote: Json): string | undefined {
  const subtype = str(remote.subtype);
  if (subtype && subtype !== "null") return subtype;
  if (remote.type === "object") return str(remote.className) ?? "object";
  return str(remote.type);
}

interface PendingCdp {
  resolve(result: Json): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface StoredBreakpoint {
  dapId: number;
  line: number;
  condition?: string;
  cdpId?: string;
  verified: boolean;
  boundLine?: number;
  message?: string;
}

export interface NodeInspectorAdapterOptions {
  /** The `node` executable used to launch programs. */
  nodePath: string;
  env: NodeJS.ProcessEnv;
  /** The workspace folder; the default working directory. */
  cwd: string;
  /** Replaces the `ps` lookup before attach by process id (tests). */
  inspectProcess?: ProcessInspector;
}

export class NodeInspectorAdapter implements DapEndpoint {
  private readonly messageListeners = new Set<(message: DapMessage) => void>();
  private readonly closeListeners = new Set<(reason: string) => void>();
  private closedReason: string | null = null;
  private seq = 1;
  private socket: WebSocket | null = null;
  private cdpSeq = 1;
  private readonly cdpPending = new Map<number, PendingCdp>();
  private program: GroupProcess | null = null;
  private mode: "launch" | "attach" | null = null;
  private stopOnEntry = false;
  private awaitingEntryPause = false;
  private entryHandled: (() => void) | null = null;
  private lastAction: "step" | "pause" | null = null;
  private readonly scripts = new Map<string, string>();
  private readonly breakpoints = new Map<string, StoredBreakpoint[]>();
  private readonly cdpToDap = new Map<string, { path: string; dapId: number }>();
  private nextBreakpointId = 1;
  private pausedFrames: Json[] = [];
  private readonly variableRefs = new Map<number, string>();
  private nextVariableRef = 1;
  private exitReported = false;
  private stdoutRest = "";
  private stderrRest = "";

  constructor(private readonly options: NodeInspectorAdapterOptions) {}

  // DapEndpoint ----------------------------------------------------------------------------------

  send(message: DapMessage): void {
    if (message.type !== "request" || typeof message.seq !== "number" || typeof message.command !== "string") return;
    const requestSeq = message.seq;
    const command = message.command;
    const args = isRecord(message.arguments) ? message.arguments : {};
    void this.handleRequest(command, args).then(
      (body) => this.emit({ type: "response", request_seq: requestSeq, command, success: true, body: body ?? {} }),
      (error: unknown) =>
        this.emit({ type: "response", request_seq: requestSeq, command, success: false, message: error instanceof Error ? error.message : String(error) }),
    );
  }

  onMessage(listener: (message: DapMessage) => void): void {
    this.messageListeners.add(listener);
  }

  onClose(listener: (reason: string) => void): void {
    if (this.closedReason !== null) listener(this.closedReason);
    else this.closeListeners.add(listener);
  }

  async dispose(): Promise<void> {
    await this.shutdown(this.mode !== "attach");
    this.close("The debug session ended.");
  }

  // Requests -------------------------------------------------------------------------------------

  private async handleRequest(command: string, args: Json): Promise<Json | undefined> {
    switch (command) {
      case "initialize":
        return {
          supportsConfigurationDoneRequest: true,
          supportsConditionalBreakpoints: true,
          supportsEvaluateForHovers: true,
          supportsTerminateRequest: true,
          supportsHitConditionalBreakpoints: false,
        };
      case "launch":
        await this.launch(args);
        return undefined;
      case "attach":
        await this.attach(args);
        return undefined;
      case "setBreakpoints":
        return this.setBreakpoints(args);
      case "setExceptionBreakpoints":
        return { breakpoints: [] };
      case "configurationDone":
        await this.cdp("Debugger.setPauseOnExceptions", { state: "none" });
        if (this.mode === "launch") {
          // The program stops at its first line; the start finishes only after that stop was kept
          // (stop on entry) or resumed, so a later pause cannot race with it.
          this.awaitingEntryPause = true;
          const entry = new Promise<void>((resolve) => {
            this.entryHandled = resolve;
            const timer = setTimeout(resolve, ENTRY_PAUSE_WAIT_MS);
            timer.unref?.();
          });
          await this.cdp("Runtime.runIfWaitingForDebugger");
          await entry;
        }
        return undefined;
      case "threads":
        return { threads: [{ id: THREAD_ID, name: "Main thread" }] };
      case "stackTrace":
        return this.stackTrace(args);
      case "scopes":
        return this.scopes(args);
      case "variables":
        return this.variables(args);
      case "evaluate":
        return this.evaluate(args);
      case "continue":
        this.lastAction = null;
        await this.cdp("Debugger.resume");
        return { allThreadsContinued: true };
      case "next":
        this.lastAction = "step";
        await this.cdp("Debugger.stepOver");
        return undefined;
      case "stepIn":
        this.lastAction = "step";
        await this.cdp("Debugger.stepInto");
        return undefined;
      case "stepOut":
        this.lastAction = "step";
        await this.cdp("Debugger.stepOut");
        return undefined;
      case "pause":
        this.lastAction = "pause";
        await this.cdp("Debugger.pause");
        return undefined;
      case "terminate":
        await this.shutdown(true);
        return undefined;
      case "disconnect": {
        const terminate = args.terminateDebuggee === true || (args.terminateDebuggee === undefined && this.mode === "launch");
        await this.shutdown(terminate);
        return undefined;
      }
      default:
        throw new Error(`The Node debugger does not support ${command}.`);
    }
  }

  private async launch(args: Json): Promise<void> {
    if (this.mode) throw new Error("The session already started.");
    const program = str(args.program);
    if (!program) throw new Error("No program to launch.");
    this.mode = "launch";
    this.stopOnEntry = args.stopOnEntry === true;
    const programArgs = Array.isArray(args.args) ? args.args.filter((value): value is string => typeof value === "string") : [];
    const runtimeArgs = Array.isArray(args.runtimeArgs) ? args.runtimeArgs.filter((value): value is string => typeof value === "string") : [];
    const cwd = str(args.cwd) ?? this.options.cwd;
    // node:test marks its own children with this variable; inherited, a debugged test would not run.
    const { NODE_TEST_CONTEXT: _testContext, ...env } = this.options.env;
    const handle = spawnGroupProcess(this.options.nodePath, ["--inspect-brk=127.0.0.1:0", ...runtimeArgs, program, ...programArgs], {
      cwd,
      env,
      stdin: "ignore",
    });
    this.program = handle;
    handle.child.stdout?.on("data", (chunk: Buffer) => this.programOutput("stdout", chunk.toString("utf8")));
    let resolveUrl: (url: string) => void = () => undefined;
    const urlFound = new Promise<string>((resolve) => {
      resolveUrl = resolve;
    });
    handle.child.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      const match = /Debugger listening on (ws:\/\/\S+)/u.exec(text);
      if (match?.[1]) resolveUrl(match[1]);
      this.programOutput("stderr", text);
    });
    void handle.exited.then(({ code, signal }) => this.programExited(code, signal));
    const url = await Promise.race([
      urlFound,
      handle.exited.then(() => {
        throw new Error("The program exited before the debugger could connect.");
      }),
      new Promise<never>((_resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("Node did not open its inspector within 10 s.")), INSPECTOR_URL_TIMEOUT_MS);
        timer.unref?.();
      }),
    ]);
    await this.connect(url);
    this.emit({ type: "event", event: "initialized" });
  }

  private async attach(args: Json): Promise<void> {
    if (this.mode) throw new Error("The session already started.");
    this.mode = "attach";
    const host = str(args.host) ?? "127.0.0.1";
    if (!isLoopbackHost(host)) throw new Error("The Node debugger attaches only to this Mac (127.0.0.1, localhost or ::1).");
    const pid = num(args.pid);
    let port = num(args.port);
    if (pid !== undefined) {
      // Node opens its inspector on the default port when it receives SIGUSR1. Only the user's own
      // `node` processes are signalled (specs/debug-workbench.md, "Security").
      await assertAttachableNodeProcess(pid, this.options.inspectProcess);
      try {
        process.kill(pid, "SIGUSR1");
      } catch (error) {
        throw new Error(`Could not signal process ${pid}: ${error instanceof Error ? error.message : String(error)}`);
      }
      port ??= 9229;
    }
    if (port === undefined) throw new Error("Enter the inspector port or a process id.");
    const url = await this.findInspectorUrl(host, port);
    await this.connect(url);
    this.emit({ type: "event", event: "initialized" });
  }

  /** Reads the inspector's target list on a loopback port (polled briefly after SIGUSR1). */
  private async findInspectorUrl(host: string, port: number): Promise<string> {
    const hostPart = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
    const deadline = Date.now() + ATTACH_WAIT_MS;
    let lastError = "";
    for (;;) {
      try {
        const response = await fetch(`http://${hostPart}:${port}/json/list`, { signal: AbortSignal.timeout(2_000) });
        const targets: unknown = await response.json();
        if (Array.isArray(targets)) {
          const target = targets.find((entry) => isRecord(entry) && typeof entry.webSocketDebuggerUrl === "string");
          if (isRecord(target)) return inspectorSocketUrl(String(target.webSocketDebuggerUrl), host, port);
        }
        lastError = "no debuggable target";
      } catch (error) {
        if (error instanceof InspectorRedirectError) throw error;
        lastError = error instanceof Error ? error.message : String(error);
      }
      if (Date.now() >= deadline) throw new Error(`No Node inspector answered on ${host}:${port} (${lastError}).`);
      await new Promise((resolve) => setTimeout(resolve, ATTACH_POLL_MS));
    }
  }

  private async connect(url: string): Promise<void> {
    const socket = new WebSocket(url);
    this.socket = socket;
    await new Promise<void>((resolve, reject) => {
      socket.addEventListener("open", () => resolve(), { once: true });
      socket.addEventListener("error", () => reject(new Error("Could not connect to the Node inspector.")), { once: true });
    });
    socket.addEventListener("message", (event) => this.handleCdp(typeof event.data === "string" ? event.data : String(event.data)));
    socket.addEventListener("close", () => {
      this.socket = null;
      for (const [id, pending] of this.cdpPending) {
        this.cdpPending.delete(id);
        clearTimeout(pending.timer);
        pending.reject(new Error("The Node inspector connection closed."));
      }
      // An attached program keeps running; the session is over for the debugger.
      if (this.mode === "attach") this.reportEnd(undefined);
    });
    await this.cdp("Runtime.enable");
    await this.cdp("Debugger.enable");
    for (const path of this.breakpoints.keys()) await this.applyBreakpoints(path);
  }

  private async setBreakpoints(args: Json): Promise<Json> {
    const source = isRecord(args.source) ? args.source : {};
    const path = str(source.path);
    if (!path) throw new Error("setBreakpoints needs a source path.");
    const requested = Array.isArray(args.breakpoints) ? args.breakpoints.filter(isRecord) : [];
    const previous = this.breakpoints.get(path) ?? [];
    await this.removeCdpBreakpoints(previous);
    const next: StoredBreakpoint[] = requested.map((entry) => {
      const condition = str(entry.condition)?.trim();
      const stored: StoredBreakpoint = {
        dapId: this.nextBreakpointId++,
        line: Math.max(1, Math.trunc(num(entry.line) ?? 1)),
        verified: false,
        ...(condition ? { condition } : {}),
      };
      if (str(entry.hitCondition)) stored.message = "Hit counts are not supported by the Node debugger; the breakpoint stops every time.";
      return stored;
    });
    this.breakpoints.set(path, next);
    if (this.socket) await this.applyBreakpoints(path);
    return {
      breakpoints: next.map((entry) => ({
        id: entry.dapId,
        verified: entry.verified,
        line: entry.boundLine ?? entry.line,
        ...(entry.message ? { message: entry.message } : {}),
      })),
    };
  }

  private async removeCdpBreakpoints(entries: readonly StoredBreakpoint[]): Promise<void> {
    for (const entry of entries) {
      if (!entry.cdpId) continue;
      this.cdpToDap.delete(entry.cdpId);
      if (this.socket) await this.cdp("Debugger.removeBreakpoint", { breakpointId: entry.cdpId }).catch(() => undefined);
    }
  }

  private async applyBreakpoints(path: string): Promise<void> {
    // Node reports scripts by their real path (for example /private/var/… for /var/…).
    const real = await realpath(path).catch(() => path);
    const forms = new Set([path, real, pathToFileURL(path).href, pathToFileURL(real).href]);
    const urlRegex = `^(?:${[...forms].map(escapeRegex).join("|")})$`;
    for (const entry of this.breakpoints.get(path) ?? []) {
      try {
        const result = await this.cdp("Debugger.setBreakpointByUrl", {
          urlRegex,
          lineNumber: entry.line - 1,
          ...(entry.condition ? { condition: entry.condition } : {}),
        });
        const cdpId = str(result.breakpointId);
        if (cdpId) {
          entry.cdpId = cdpId;
          this.cdpToDap.set(cdpId, { path, dapId: entry.dapId });
        }
        const locations = Array.isArray(result.locations) ? result.locations.filter(isRecord) : [];
        if (locations.length > 0) {
          entry.verified = true;
          entry.boundLine = (num(locations[0]!.lineNumber) ?? entry.line - 1) + 1;
        } else if (!entry.message) {
          entry.message = "Bound when the script loads.";
        }
      } catch (error) {
        entry.message = error instanceof Error ? error.message : String(error);
      }
    }
  }

  private stackTrace(args: Json): Json {
    const start = Math.max(0, num(args.startFrame) ?? 0);
    const levels = Math.max(1, Math.min(200, num(args.levels) ?? 200));
    const frames = this.pausedFrames.slice(start, start + levels).map((frame, offset) => {
      const location = isRecord(frame.location) ? frame.location : {};
      const url = this.scripts.get(str(location.scriptId) ?? "") ?? str(frame.url) ?? "";
      let path: string | undefined;
      if (url.startsWith("file://")) {
        try {
          path = fileURLToPath(url);
        } catch {
          path = undefined;
        }
      } else if (url.startsWith("/")) {
        path = url;
      }
      return {
        id: start + offset,
        name: str(frame.functionName) || "(anonymous)",
        line: (num(location.lineNumber) ?? 0) + 1,
        column: (num(location.columnNumber) ?? 0) + 1,
        ...(path ? { source: { path, name: path.split("/").pop() } } : { source: { name: url || "(unknown)" }, presentationHint: "subtle" }),
      };
    });
    return { stackFrames: frames, totalFrames: this.pausedFrames.length };
  }

  private scopes(args: Json): Json {
    const frame = this.pausedFrames[num(args.frameId) ?? -1];
    if (!frame) throw new Error("That frame is no longer available.");
    const chain = Array.isArray(frame.scopeChain) ? frame.scopeChain.filter(isRecord) : [];
    const names: Record<string, string> = {
      local: "Local",
      closure: "Closure",
      block: "Block",
      catch: "Catch",
      with: "With",
      script: "Script",
      module: "Module",
      global: "Global",
      eval: "Eval",
      wasmExpressionStack: "Stack",
    };
    return {
      scopes: chain.map((scope) => {
        const object = isRecord(scope.object) ? scope.object : {};
        const objectId = str(object.objectId);
        const type = str(scope.type) ?? "scope";
        return {
          name: names[type] ?? type,
          variablesReference: objectId ? this.registerObject(objectId) : 0,
          expensive: type === "global",
        };
      }),
    };
  }

  private registerObject(objectId: string): number {
    const reference = this.nextVariableRef++;
    this.variableRefs.set(reference, objectId);
    return reference;
  }

  private async variables(args: Json): Promise<Json> {
    const objectId = this.variableRefs.get(num(args.variablesReference) ?? -1);
    if (!objectId) throw new Error("Those variables are no longer available.");
    const result = await this.cdp("Runtime.getProperties", { objectId, ownProperties: true, generatePreview: true });
    const properties = Array.isArray(result.result) ? result.result.filter(isRecord) : [];
    const variables: Json[] = [];
    for (const property of properties) {
      if (variables.length >= MAX_VARIABLES) break;
      const name = str(property.name) ?? "?";
      if (name === "__proto__") continue;
      const value = isRecord(property.value) ? property.value : undefined;
      if (!value) {
        if (isRecord(property.get)) variables.push({ name, value: "(getter)", variablesReference: 0 });
        continue;
      }
      const childId = str(value.objectId);
      variables.push({
        name,
        value: formatRemoteObject(value),
        ...(remoteType(value) ? { type: remoteType(value) } : {}),
        variablesReference: childId && value.type === "object" && value.subtype !== "null" ? this.registerObject(childId) : 0,
      });
    }
    return { variables };
  }

  private async evaluate(args: Json): Promise<Json> {
    const expression = str(args.expression);
    if (!expression) throw new Error("Enter an expression.");
    const frameIndex = num(args.frameId);
    const frame = frameIndex === undefined ? undefined : this.pausedFrames[frameIndex];
    // Watch expressions must not change the program (specs/debug-workbench.md, "Security").
    const throwOnSideEffect = args.context === "watch" || args.context === "hover";
    const result = frame
      ? await this.cdp("Debugger.evaluateOnCallFrame", { callFrameId: str(frame.callFrameId), expression, generatePreview: true, throwOnSideEffect })
      : await this.cdp("Runtime.evaluate", { expression, generatePreview: true, ...(throwOnSideEffect ? { throwOnSideEffect } : { replMode: true }) });
    if (isRecord(result.exceptionDetails)) {
      const exception = isRecord(result.exceptionDetails.exception) ? result.exceptionDetails.exception : undefined;
      if (throwOnSideEffect && /side-effect/iu.test(str(exception?.description) ?? "")) {
        throw new Error("Not evaluated: the expression has side effects.");
      }
      throw new Error(cut(str(exception?.description) ?? str(result.exceptionDetails.text) ?? "The expression threw an exception."));
    }
    const remote = isRecord(result.result) ? result.result : { type: "undefined" };
    const childId = str(remote.objectId);
    return {
      result: formatRemoteObject(remote),
      ...(remoteType(remote) ? { type: remoteType(remote) } : {}),
      variablesReference: childId && remote.type === "object" && remote.subtype !== "null" ? this.registerObject(childId) : 0,
    };
  }

  // Inspector events -----------------------------------------------------------------------------

  private handleCdp(text: string): void {
    let message: unknown;
    try {
      message = JSON.parse(text);
    } catch {
      return;
    }
    if (!isRecord(message)) return;
    if (typeof message.id === "number") {
      const pending = this.cdpPending.get(message.id);
      if (!pending) return;
      this.cdpPending.delete(message.id);
      clearTimeout(pending.timer);
      if (isRecord(message.error)) pending.reject(new Error(str(message.error.message) ?? "Inspector request failed."));
      else pending.resolve(isRecord(message.result) ? message.result : {});
      return;
    }
    const params = isRecord(message.params) ? message.params : {};
    switch (message.method) {
      case "Debugger.scriptParsed": {
        const scriptId = str(params.scriptId);
        const url = str(params.url);
        if (scriptId && url) this.scripts.set(scriptId, url);
        return;
      }
      case "Debugger.breakpointResolved": {
        const mapping = this.cdpToDap.get(str(params.breakpointId) ?? "");
        const location = isRecord(params.location) ? params.location : {};
        if (!mapping) return;
        const entry = this.breakpoints.get(mapping.path)?.find((candidate) => candidate.dapId === mapping.dapId);
        if (!entry) return;
        entry.verified = true;
        entry.boundLine = (num(location.lineNumber) ?? entry.line - 1) + 1;
        delete entry.message;
        this.emit({
          type: "event",
          event: "breakpoint",
          body: { reason: "changed", breakpoint: { id: entry.dapId, verified: true, line: entry.boundLine, source: { path: mapping.path } } },
        });
        return;
      }
      case "Debugger.paused":
        this.paused(params);
        return;
      case "Debugger.resumed":
        this.pausedFrames = [];
        this.variableRefs.clear();
        this.emit({ type: "event", event: "continued", body: { threadId: THREAD_ID, allThreadsContinued: true } });
        return;
      case "Runtime.consoleAPICalled":
        // A launched program's output arrives through its pipes; an attached one's only here.
        if (this.mode === "attach") {
          const values = Array.isArray(params.args) ? params.args.filter(isRecord) : [];
          const line = values.map((value) => (value.type === "string" ? String(value.value) : formatRemoteObject(value))).join(" ");
          this.emit({ type: "event", event: "output", body: { category: params.type === "error" ? "stderr" : "stdout", output: `${line}\n` } });
        }
        return;
      default:
        return;
    }
  }

  private paused(params: Json): void {
    const hit = Array.isArray(params.hitBreakpoints) ? params.hitBreakpoints : [];
    const cdpReason = str(params.reason) ?? "other";
    if (this.awaitingEntryPause) {
      this.awaitingEntryPause = false;
      const handled = this.entryHandled;
      this.entryHandled = null;
      if (!this.stopOnEntry && hit.length === 0) {
        void this.cdp("Debugger.resume")
          .catch(() => undefined)
          .finally(() => handled?.());
        return;
      }
      queueMicrotask(() => handled?.());
    }
    this.pausedFrames = Array.isArray(params.callFrames) ? params.callFrames.filter(isRecord) : [];
    this.variableRefs.clear();
    let reason: string;
    if (hit.length > 0) reason = "breakpoint";
    else if (cdpReason === "exception" || cdpReason === "promiseRejection") reason = "exception";
    else if (cdpReason === "Break on start") reason = "entry";
    else if (this.lastAction) reason = this.lastAction;
    else if (cdpReason === "other" || cdpReason === "debugCommand") reason = "pause";
    else reason = cdpReason;
    this.lastAction = null;
    const data = isRecord(params.data) ? params.data : undefined;
    const description = reason === "exception" && data ? str(data.description)?.split("\n", 1)[0] : undefined;
    this.emit({
      type: "event",
      event: "stopped",
      body: { reason, threadId: THREAD_ID, allThreadsStopped: true, ...(description ? { description, text: description } : {}) },
    });
  }

  private programOutput(category: "stdout" | "stderr", text: string): void {
    const combined = (category === "stdout" ? this.stdoutRest : this.stderrRest) + text;
    const lines = combined.split("\n");
    const rest = lines.pop() ?? "";
    if (category === "stdout") this.stdoutRest = rest;
    else this.stderrRest = rest;
    const shown: string[] = [];
    for (const line of lines) {
      if (category === "stderr" && BANNER_LINES.some((pattern) => pattern.test(line.trimEnd()))) {
        // Node waits for the debugger to leave after the program finished; leave so it can exit.
        if (line.startsWith("Waiting for the debugger to disconnect")) this.socket?.close();
        continue;
      }
      shown.push(line);
    }
    if (shown.length > 0) this.emit({ type: "event", event: "output", body: { category, output: `${shown.join("\n")}\n` } });
  }

  private programExited(code: number | null, signal: NodeJS.Signals | null): void {
    for (const [category, rest] of [["stdout", this.stdoutRest], ["stderr", this.stderrRest]] as const) {
      if (rest) this.emit({ type: "event", event: "output", body: { category, output: rest } });
    }
    this.stdoutRest = "";
    this.stderrRest = "";
    this.socket?.close();
    this.reportEnd(code ?? (signal ? 128 : undefined));
  }

  private reportEnd(exitCode: number | undefined): void {
    if (this.exitReported) return;
    this.exitReported = true;
    if (exitCode !== undefined) this.emit({ type: "event", event: "exited", body: { exitCode } });
    this.emit({ type: "event", event: "terminated", body: {} });
  }

  private async shutdown(terminateProgram: boolean): Promise<void> {
    if (this.mode === "attach" && this.socket) {
      // Leave the attached program running and unpaused.
      await this.cdp("Debugger.resume").catch(() => undefined);
      await this.cdp("Debugger.disable").catch(() => undefined);
      this.socket?.close();
    }
    if (terminateProgram && this.program?.running) await this.program.terminate();
    else this.socket?.close();
    this.reportEnd(undefined);
  }

  // Plumbing -------------------------------------------------------------------------------------

  private cdp(method: string, params?: Json): Promise<Json> {
    const socket = this.socket;
    if (!socket || socket.readyState !== WebSocket.OPEN) return Promise.reject(new Error("The program is not connected to the debugger."));
    const id = this.cdpSeq++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.cdpPending.delete(id);
        reject(new Error(`The Node inspector did not answer ${method}.`));
      }, CDP_TIMEOUT_MS);
      timer.unref?.();
      this.cdpPending.set(id, { resolve, reject, timer });
      socket.send(JSON.stringify({ id, method, ...(params ? { params } : {}) }));
    });
  }

  private emit(message: Json): void {
    if (this.closedReason !== null) return;
    const full = { seq: this.seq++, ...message };
    queueMicrotask(() => {
      for (const listener of this.messageListeners) listener(full);
    });
  }

  private close(reason: string): void {
    if (this.closedReason !== null) return;
    // Deliver queued events (terminated) before closing.
    queueMicrotask(() => {
      if (this.closedReason !== null) return;
      this.closedReason = reason;
      for (const listener of this.closeListeners) listener(reason);
      this.closeListeners.clear();
    });
  }
}
