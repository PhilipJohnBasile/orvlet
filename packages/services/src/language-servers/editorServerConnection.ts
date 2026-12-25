// One editor language server process and its relay (specs/lsp.md, "Editor language servers").
// The renderer owns the LSP session; this class frames messages, rewrites the first `initialize`
// to the checked workspace, answers the server requests the Host owns and reports how the process
// ended. It never restarts the server.
import { spawn, type ChildProcess } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Emitter, type Event } from "@orvlet/rpc";
import {
  isJsonRecord,
  jsonRpcMessageSchema,
  type LanguageServerStateEvent,
  type LspServerSpec,
} from "@orvlet/shared/language-servers";
import { encodeLspMessage, encodeLspText, LspMessageReader } from "@orvlet/shared/language-servers-node";
import { sanitizeOrvletRuntimeEnv } from "@orvlet/shared";
import {
  applyShellEnvironmentSet,
  filterInheritedEnvironment,
  type ShellEnvironmentPolicy,
} from "@orvlet/shared/shell-environment";
import {
  attachParentDeathWatchdog,
  withParentDeathWatchdogStdio,
  wrapWithParentDeathWatchdog,
} from "@orvlet/shared/parent-death-watchdog";
import { withProgramDirectoryOnPath } from "./programPath.js";

const STDERR_TAIL_BYTES = 8 * 1024;
const MAX_BUFFERED_MESSAGES = 256;
const SHUTDOWN_REQUEST_MS = 2_000;
const EXIT_WAIT_MS = 1_000;
const KILL_WAIT_MS = 1_000;
const SHUTDOWN_ID = "orvlet-editor-shutdown";
const MAX_OPEN_COMMANDS = 8;
const OPEN_COMMAND_WINDOW_MS = 60_000;

export class LanguageServerRelayError extends Error {
  override name = "LanguageServerRelayError";
}

export interface EditorServerConnectionOptions {
  connectionId: string;
  clientId: string;
  workspaceKey: string;
  workspacePath: string;
  spec: LspServerSpec;
  /** Resolved absolute executable. */
  executable: string;
  /** Optional pre-wrapped launch (e.g. macOS Seatbelt private-state guard). */
  launch?: { file: string; args: readonly string[] };
  /** Shell environment policy (specs/shell-environment-policy.md); absent means the default secret-scrubbing policy. */
  environmentPolicy?: ShellEnvironmentPolicy;
  env: NodeJS.ProcessEnv;
  onExit(connection: EditorServerConnection, unexpected: boolean): void;
}

export function buildEditorServerEnv(
  rawEnv: NodeJS.ProcessEnv,
  executable: string,
  specEnv: Readonly<Record<string, string>> | undefined,
  environmentPolicy: ShellEnvironmentPolicy | undefined,
): NodeJS.ProcessEnv {
  const stringEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value === "string") stringEnv[key] = value;
  }
  const filtered = filterInheritedEnvironment(sanitizeOrvletRuntimeEnv(stringEnv), environmentPolicy).env;
  applyShellEnvironmentSet(filtered, environmentPolicy);
  return { ...withProgramDirectoryOnPath(filtered, executable), ...specEnv };
}

/** Messages buffered until the renderer subscribes, then delivered in order. */
function createBufferedEmitter(): { emitter: Emitter<string>; fire(message: string): void } {
  let listening = false;
  let pending: string[] = [];
  const emitter: Emitter<string> = new Emitter<string>({
    onWillAddFirstListener: () => {
      listening = true;
      const flush = pending;
      pending = [];
      queueMicrotask(() => {
        for (const message of flush) emitter.fire(message);
      });
    },
    onDidRemoveLastListener: () => {
      listening = false;
    },
  });
  return {
    emitter,
    fire(message) {
      if (listening) {
        emitter.fire(message);
        return;
      }
      if (pending.length < MAX_BUFFERED_MESSAGES) pending.push(message);
    },
  };
}

export class EditorServerConnection {
  readonly startedAt = Date.now();
  private readonly child: ChildProcess;
  private readonly messages = createBufferedEmitter();
  private readonly states = new Emitter<LanguageServerStateEvent>();
  private stderrTail = "";
  private initializeSeen = false;
  private closing = false;
  private exited = false;
  private lastState: LanguageServerStateEvent = { state: "running" };
  /**
   * Ids of `workspace/executeCommand` requests the editor sent that the server has not answered:
   * while one is open, the server's `workspace/applyEdit` goes to the editor (specs/lsp.md).
   */
  private readonly openCommands = new Map<string | number, number>();
  private shutdownResolve: (() => void) | null = null;
  lastActivity = Date.now();

  constructor(private readonly options: EditorServerConnectionOptions) {
    const baseFile = options.launch?.file ?? options.executable;
    const baseArgs = options.launch?.args ?? options.spec.args;
    const launch = wrapWithParentDeathWatchdog(baseFile, baseArgs, { platform: process.platform });
    this.child = spawn(launch.file, [...launch.args], {
      cwd: options.workspacePath,
      env: buildEditorServerEnv(options.env, options.executable, options.spec.env, options.environmentPolicy),
      stdio: withParentDeathWatchdogStdio(["pipe", "pipe", "pipe"]) as ["pipe", "pipe", "pipe"],
      detached: true,
      windowsHide: true,
    });
    attachParentDeathWatchdog(this.child);
    const reader = new LspMessageReader(
      (message, text) => this.receive(message, text),
      (error) => {
        this.appendStderr(`\n${error.message}`);
        this.kill("SIGKILL");
      },
    );
    this.child.stdout?.on("data", (chunk: Buffer) => reader.push(chunk));
    this.child.stderr?.on("data", (chunk: Buffer) => this.appendStderr(chunk.toString("utf8")));
    this.child.stdin?.on("error", () => undefined);
    this.child.once("error", (error) => {
      this.appendStderr(`\n${error.message}`);
      this.handleExit(null, null);
    });
    this.child.once("exit", (code, signal) => this.handleExit(code, signal));
  }

  get id(): string {
    return this.options.connectionId;
  }
  get clientId(): string {
    return this.options.clientId;
  }
  get workspaceKey(): string {
    return this.options.workspaceKey;
  }
  get workspacePath(): string {
    return this.options.workspacePath;
  }
  get serverName(): string {
    return this.options.spec.name;
  }
  get isOpen(): boolean {
    return !this.closing && !this.exited;
  }
  get onMessage(): Event<string> {
    return this.messages.emitter.event;
  }
  /** State changes; a subscriber also receives the current state once. */
  get onState(): Event<LanguageServerStateEvent> {
    return (listener) => {
      const current = this.lastState;
      queueMicrotask(() => listener(current));
      return this.states.event(listener);
    };
  }

  /** Tells the editor why the Host is about to stop this server (before `shutdown`). */
  announceStop(message: string): void {
    if (!this.isOpen) return;
    this.lastState = { state: "exited", message };
    this.states.fire(this.lastState);
  }

  /** Relays one renderer message (JSON text) to the server. */
  send(text: string): void {
    if (!this.isOpen) throw new LanguageServerRelayError("The language server connection closed.");
    let value: unknown;
    try {
      value = JSON.parse(text);
    } catch {
      throw new LanguageServerRelayError("The message is not valid JSON.");
    }
    const parsed = jsonRpcMessageSchema.safeParse(value);
    if (!parsed.success || !isJsonRecord(value)) {
      throw new LanguageServerRelayError("The message is not a JSON-RPC 2.0 message.");
    }
    if (value.method === "exit") throw new LanguageServerRelayError("The Host stops language servers itself.");
    this.lastActivity = Date.now();
    if (value.method === "workspace/executeCommand" && (typeof value.id === "string" || typeof value.id === "number")) {
      this.pruneOpenCommands();
      if (this.openCommands.size >= MAX_OPEN_COMMANDS) throw new LanguageServerRelayError("Too many language server commands are running.");
      this.openCommands.set(value.id, Date.now());
    }
    if (value.method === "initialize") {
      if (this.initializeSeen) throw new LanguageServerRelayError("The language server is already initialized.");
      this.initializeSeen = true;
      this.write(encodeLspMessage({ ...value, params: this.initializeParams(value.params) }));
      return;
    }
    this.write(encodeLspText(text));
  }

  private initializeParams(params: unknown): Record<string, unknown> {
    const input = isJsonRecord(params) ? params : {};
    const rootUri = pathToFileURL(this.options.workspacePath).href;
    const name = this.options.workspacePath.split("/").filter(Boolean).pop() ?? this.options.workspacePath;
    const { initializationOptions: _ignored, ...rest } = input;
    const capabilities = isJsonRecord(rest.capabilities) ? rest.capabilities : {};
    const workspaceCapabilities = isJsonRecord(capabilities.workspace) ? capabilities.workspace : {};
    rest.capabilities = { ...capabilities, workspace: { ...workspaceCapabilities, applyEdit: true } };
    const initializationOptions = this.options.spec.initializationOptions;
    return {
      ...rest,
      processId: process.pid,
      rootUri,
      rootPath: this.options.workspacePath,
      workspaceFolders: [{ uri: rootUri, name }],
      ...(initializationOptions === undefined ? {} : { initializationOptions }),
    };
  }

  private write(frame: Buffer): void {
    this.child.stdin?.write(frame);
  }

  private receive(message: unknown, text: string): void {
    this.lastActivity = Date.now();
    if (!isJsonRecord(message)) return;
    if (message.id === SHUTDOWN_ID && message.method === undefined) {
      this.shutdownResolve?.();
      return;
    }
    if (message.method === undefined && (typeof message.id === "string" || typeof message.id === "number")) {
      this.openCommands.delete(message.id);
    }
    if (typeof message.method === "string" && message.id !== undefined && message.id !== null) {
      const answer = this.answerServerRequest(message.method, message.params);
      if (answer.handled) {
        this.write(encodeLspMessage({ jsonrpc: "2.0", id: message.id, result: answer.result }));
        return;
      }
    }
    this.messages.fire(text);
  }

  /** Server-to-client requests the Host answers itself (specs/lsp.md). */
  private answerServerRequest(method: string, params: unknown): { handled: boolean; result?: unknown } {
    switch (method) {
      case "workspace/configuration": {
        const items = isJsonRecord(params) && Array.isArray(params.items) ? params.items : [];
        return { handled: true, result: items.map((item) => this.configurationFor(item)) };
      }
      case "workspace/workspaceFolders": {
        const uri = pathToFileURL(this.options.workspacePath).href;
        return { handled: true, result: [{ uri, name: this.options.workspacePath.split("/").pop() ?? uri }] };
      }
      case "client/registerCapability":
      case "client/unregisterCapability":
      case "window/workDoneProgress/create":
      case "window/showMessageRequest":
        return { handled: true, result: null };
      case "workspace/applyEdit":
        // Only the edit of a command the editor is running goes to the editor, which applies it.
        this.pruneOpenCommands();
        if (this.openCommands.size > 0) return { handled: false };
        return { handled: true, result: { applied: false, failureReason: "Orvlet applies edits in the editor." } };
      default:
        return { handled: false };
    }
  }

  /** A command the server never answered stops counting after a minute (specs/lsp.md). */
  private pruneOpenCommands(): void {
    const oldest = Date.now() - OPEN_COMMAND_WINDOW_MS;
    for (const [id, startedAt] of this.openCommands) if (startedAt < oldest) this.openCommands.delete(id);
  }

  private configurationFor(item: unknown): unknown {
    const settings = this.options.spec.settings;
    if (!isJsonRecord(item) || typeof item.section !== "string" || !item.section) return settings ?? null;
    let current: unknown = settings;
    for (const part of item.section.split(".")) {
      if (!isJsonRecord(current)) return null;
      current = current[part];
    }
    return current ?? null;
  }

  private appendStderr(text: string): void {
    this.stderrTail = (this.stderrTail + text).slice(-STDERR_TAIL_BYTES);
  }

  private handleExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this.exited) return;
    this.exited = true;
    this.openCommands.clear();
    this.shutdownResolve?.();
    const unexpected = !this.closing;
    if (unexpected) {
      const how = code !== null ? `exit code ${code}` : signal ? `signal ${signal}` : "an error";
      const tail = this.stderrTail.trim();
      this.lastState = {
        state: code === null && !signal ? "failed" : "exited",
        message: `${this.serverName} stopped (${how}).${tail ? `\n${tail}` : ""}`.slice(0, 10_000),
      };
      this.states.fire(this.lastState);
    }
    this.options.onExit(this, unexpected);
  }

  private kill(signal: NodeJS.Signals): void {
    try {
      if (this.child.pid) process.kill(-this.child.pid, signal);
      else this.child.kill(signal);
    } catch {
      // Already gone.
    }
  }

  /** Ends the server: `shutdown` (2 s), `exit`, then SIGTERM and SIGKILL to its process group. */
  async shutdown(): Promise<void> {
    if (this.exited) return;
    this.closing = true;
    const exitedPromise = new Promise<void>((resolve) => {
      if (this.exited) resolve();
      else this.child.once("exit", () => resolve());
    });
    const waitFor = (ms: number) =>
      Promise.race([exitedPromise.then(() => true), new Promise<boolean>((resolve) => setTimeout(() => resolve(false), ms).unref())]);
    if (this.initializeSeen) {
      const acknowledged = new Promise<void>((resolve) => {
        this.shutdownResolve = resolve;
      });
      this.write(encodeLspMessage({ jsonrpc: "2.0", id: SHUTDOWN_ID, method: "shutdown", params: null }));
      await Promise.race([acknowledged, new Promise<void>((resolve) => setTimeout(resolve, SHUTDOWN_REQUEST_MS).unref())]);
      if (!this.exited) this.write(encodeLspMessage({ jsonrpc: "2.0", method: "exit", params: null }));
    }
    this.child.stdin?.end();
    if (await waitFor(EXIT_WAIT_MS)) return;
    this.kill("SIGTERM");
    if (await waitFor(KILL_WAIT_MS)) return;
    this.kill("SIGKILL");
    await waitFor(KILL_WAIT_MS);
  }

  dispose(): void {
    this.messages.emitter.dispose();
    this.states.dispose();
  }
}
