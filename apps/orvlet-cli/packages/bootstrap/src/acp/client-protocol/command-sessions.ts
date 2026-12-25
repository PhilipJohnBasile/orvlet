// Sandboxed command sessions of the client protocol (specs/client-protocol-extensions.md, row 1801).
// `_orvlet/command/*` runs one argv command in a session's folder under the same command sandbox,
// approval and network rules as the agent's `Bash` tool, without creating a task. The sandbox is
// reached through `CommandSandboxPort`, so nothing here weakens or replaces it: no sandbox, no run.
import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { attachParentDeathWatchdog, wrapWithParentDeathWatchdog } from "@orvlet/shared/parent-death-watchdog";
import { z } from "zod";
import { AcpError, AcpErrorCode, parseParams } from "../protocol.js";
import { PTY_HELPER_CONTROL_FD, PTY_HELPER_SOURCE, findPython } from "./pty-helper.js";
import { ruleBehavior, type PermissionRulesPort } from "./permission-rules.js";
import { pathRefusal, resolveWorkspacePath } from "./workspace-paths.js";

export const COMMAND_MAX_PROCESSES_PER_CONNECTION = 8;
export const COMMAND_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;
export const COMMAND_TERMINATE_GRACE_MS = 3000;
export const COMMAND_MAX_TIMEOUT_MS = 3_600_000;

const sessionId = z.string().min(1).max(512);
const processId = z.string().min(1).max(64).regex(/^[A-Za-z0-9._:-]+$/u);
const terminal = z.object({ rows: z.number().int().min(1).max(500), cols: z.number().int().min(1).max(1000) }).strict();

export const commandParamsSchemas = {
  exec: z
    .object({
      sessionId,
      processId,
      argv: z.array(z.string().max(65_536)).min(1).max(256),
      cwd: z.string().min(1).max(4096).optional(),
      tty: terminal.optional(),
      timeoutMs: z.number().int().min(100).max(COMMAND_MAX_TIMEOUT_MS).optional(),
    })
    .strict(),
  write: z
    .object({ sessionId, processId, text: z.string().max(1024 * 1024).default(""), closeStdin: z.boolean().default(false) })
    .strict(),
  resize: z.object({ sessionId, processId }).merge(terminal).strict(),
  terminate: z.object({ sessionId, processId }).strict(),
};

/** The final command to spawn (the sandbox wrapper around the requested one) and its environment. */
export interface PreparedSandbox {
  /** True when the OS command sandbox confines the command; false for a Full access workspace policy. */
  sandboxed: boolean;
  file: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  mode: string;
  network: string;
  /** The variables the sandbox itself adds (mode marker, private temporary folder); merged into a caller's own environment. */
  setEnv?: Record<string, string>;
  /** Called once the command ended (network proxy leases, masked copies). */
  release?: () => void;
}

/** The command sandbox of the workspace; `prepare` throws an `AcpError` when it cannot be enforced. */
export interface CommandSandboxPort {
  prepare(input: { command: { file: string; args: readonly string[] }; cwd: string; workspaceRoot: string; env: NodeJS.ProcessEnv }): Promise<PreparedSandbox>;
  /** The PATH-resolved environment used to find helpers such as python3. */
  readonly env: NodeJS.ProcessEnv;
}

export interface CommandSessionView {
  cwd: string;
  modeId(): string;
  /** Asks the client to approve the command; resolves false for anything but an allow. */
  requestApproval(input: { argv: readonly string[]; cwd: string }): Promise<{ approved: boolean; finish(success: boolean): void }>;
}

export interface ClientCommandsDeps {
  requireSession(sessionId: string): CommandSessionView;
  notify(method: string, params: unknown): void;
  sandbox: CommandSandboxPort;
  /** The project's permission rules for `Bash` (deny refuses, allow skips the prompt, as for the agent). */
  permissionRules?: PermissionRulesPort;
}

interface LiveProcess {
  child: ChildProcess;
  sessionId: string;
  tty: boolean;
  terminate(): void;
}

export class ClientCommands {
  private readonly live = new Map<string, LiveProcess>();

  constructor(private readonly deps: ClientCommandsDeps) {}

  private key(session: string, id: string): string {
    return `${session}\u0000${id}`;
  }

  async exec(rawParams: unknown): Promise<{ exitCode: number | null; signal: string | null; truncated: boolean }> {
    const params = parseParams(commandParamsSchemas.exec, rawParams);
    const session = this.deps.requireSession(params.sessionId);
    const key = this.key(params.sessionId, params.processId);
    if (this.live.has(key))
      throw new AcpError(AcpErrorCode.InvalidParams, `Process id already in use: ${params.processId}`, { reason: "process_exists" });
    if (this.live.size >= COMMAND_MAX_PROCESSES_PER_CONNECTION)
      throw new AcpError(AcpErrorCode.InvalidParams, `At most ${COMMAND_MAX_PROCESSES_PER_CONNECTION} commands at a time.`, { reason: "too_many_processes" });
    const modeId = session.modeId();
    if (modeId === "plan")
      throw pathRefusal("approval_required", "Plan mode is read-only: commands cannot run in this session.", { mode: modeId });
    const cwd = params.cwd
      ? (await resolveWorkspacePath({ workspaceRoot: session.cwd, path: params.cwd, access: "read" })).real
      : (await resolveWorkspacePath({ workspaceRoot: session.cwd, path: session.cwd, access: "read" })).real;

    // Reserve the id before any await so two requests cannot both pass the check above.
    const placeholder: LiveProcess = { child: undefined as unknown as ChildProcess, sessionId: params.sessionId, tty: params.tty !== undefined, terminate: () => undefined };
    this.live.set(key, placeholder);
    let closeToolCall: ((success: boolean) => void) | undefined;
    try {
      const rule = await ruleBehavior(this.deps.permissionRules, session.cwd, ["Bash"], { command: params.argv.join(" ") });
      if (rule.behavior === "deny")
        throw pathRefusal("permission_rule", `A project permission rule denies this command (${rule.rule ?? "rule"}).`, { rule: rule.rule });
      if ((modeId !== "yolo" && rule.behavior !== "allow") || rule.behavior === "ask") {
        const approval = await session.requestApproval({ argv: params.argv, cwd });
        let closed = false;
        closeToolCall = (success) => {
          if (closed) return;
          closed = true;
          approval.finish(success);
        };
        if (!approval.approved) throw pathRefusal("approval_required", "The command was not approved.", { mode: modeId });
      }
      const result = await this.run({ params, key, cwd, workspaceRoot: session.cwd, placeholder });
      closeToolCall?.(result.exitCode === 0);
      return result;
    } catch (error) {
      closeToolCall?.(false);
      throw error;
    } finally {
      this.live.delete(key);
    }
  }

  private async run(input: {
    params: z.infer<typeof commandParamsSchemas.exec>;
    key: string;
    cwd: string;
    workspaceRoot: string;
    placeholder: LiveProcess;
  }): Promise<{ exitCode: number | null; signal: string | null; truncated: boolean }> {
    const { params } = input;
    // The requested command is always the one the sandbox wraps.
    const sandbox = await this.deps.sandbox.prepare({
      command: { file: params.argv[0]!, args: params.argv.slice(1) },
      cwd: input.cwd,
      workspaceRoot: input.workspaceRoot,
      env: this.deps.sandbox.env,
    });
    let wrapped: { file: string; args: readonly string[] };
    if (params.tty) {
      // The terminal is created outside the sandbox (the sandbox profile allows a confined command to
      // use a terminal it inherits, not to create one): the small helper holds the terminal and runs
      // the already sandboxed command as its child.
      const python = await findPython(this.deps.sandbox.env);
      if (!python) {
        sandbox.release?.();
        throw new AcpError(AcpErrorCode.InternalError, "A terminal needs python3 on PATH; nothing was run.", { reason: "pty_unavailable" });
      }
      wrapped = wrapWithParentDeathWatchdog(python, [
        "-I",
        "-c",
        PTY_HELPER_SOURCE,
        String(params.tty.rows),
        String(params.tty.cols),
        sandbox.file,
        ...sandbox.args,
      ]);
    } else {
      wrapped = wrapWithParentDeathWatchdog(sandbox.file, sandbox.args);
    }
    const stdio: Array<"pipe"> = params.tty ? ["pipe", "pipe", "pipe", "pipe", "pipe"] : ["pipe", "pipe", "pipe", "pipe"];
    const env = { ...sandbox.env, ...(params.tty ? { TERM: "xterm-256color" } : {}) };
    const child = spawn(wrapped.file, [...wrapped.args], { cwd: input.cwd, env, detached: true, shell: false, stdio });
    attachParentDeathWatchdog(child);
    child.stdin?.on("error", () => undefined);
    (child.stdio[PTY_HELPER_CONTROL_FD] as { on?: (event: string, listener: () => void) => void } | null | undefined)?.on?.("error", () => undefined);

    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const signalGroup = (signal: NodeJS.Signals) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        // The group already ended.
      }
    };
    const terminate = () => {
      signalGroup("SIGTERM");
      killTimer ??= setTimeout(() => signalGroup("SIGKILL"), COMMAND_TERMINATE_GRACE_MS);
      killTimer.unref?.();
    };
    input.placeholder.child = child;
    input.placeholder.terminate = terminate;

    let sent = 0;
    let truncated = false;
    let seq = 0;
    const emit = (stream: "stdout" | "stderr", decoder: StringDecoder, chunk: Buffer) => {
      if (sent >= COMMAND_MAX_OUTPUT_BYTES) {
        truncated = true;
        return;
      }
      const room = COMMAND_MAX_OUTPUT_BYTES - sent;
      const part = chunk.byteLength > room ? chunk.subarray(0, room) : chunk;
      if (part.byteLength < chunk.byteLength) truncated = true;
      sent += part.byteLength;
      const text = decoder.write(part);
      if (text) this.deps.notify("_orvlet/command/output", { sessionId: params.sessionId, processId: params.processId, stream, seq: seq++, text });
    };
    const outDecoder = new StringDecoder("utf8");
    const errDecoder = new StringDecoder("utf8");
    child.stdout?.on("data", (chunk: Buffer) => emit("stdout", outDecoder, chunk));
    child.stderr?.on("data", (chunk: Buffer) => emit("stderr", errDecoder, chunk));

    const timeout = params.timeoutMs ? setTimeout(terminate, params.timeoutMs) : undefined;
    timeout?.unref?.();
    try {
      return await new Promise((resolveExit, reject) => {
        child.once("error", reject);
        child.once("close", (code, signal) => {
          for (const [stream, decoder] of [["stdout", outDecoder], ["stderr", errDecoder]] as const) {
            const rest = decoder.end();
            if (rest) this.deps.notify("_orvlet/command/output", { sessionId: params.sessionId, processId: params.processId, stream, seq: seq++, text: rest });
          }
          resolveExit({ exitCode: code, signal: signal ?? null, truncated });
        });
      });
    } finally {
      if (timeout) clearTimeout(timeout);
      if (killTimer) clearTimeout(killTimer);
      sandbox.release?.();
      // Anything left in the process group ends with the command.
      signalGroup("SIGKILL");
      (child.stdio[3] as { destroy?: () => void } | null | undefined)?.destroy?.();
    }
  }

  private requireLive(session: string, id: string): LiveProcess {
    const entry = this.live.get(this.key(session, id));
    if (!entry?.child?.pid)
      throw new AcpError(AcpErrorCode.InvalidParams, `No running command: ${id}`, { reason: "unknown_process" });
    return entry;
  }

  async write(rawParams: unknown) {
    const params = parseParams(commandParamsSchemas.write, rawParams);
    this.deps.requireSession(params.sessionId);
    const entry = this.requireLive(params.sessionId, params.processId);
    const stdin = entry.child.stdin;
    if (!stdin || stdin.destroyed || stdin.writableEnded)
      throw new AcpError(AcpErrorCode.InvalidParams, "The command's input is closed.", { reason: "stdin_closed" });
    await new Promise<void>((resolveWrite) => {
      if (params.text.length === 0) return resolveWrite();
      stdin.write(params.text, () => resolveWrite());
    });
    if (params.closeStdin) stdin.end();
    return {};
  }

  async resize(rawParams: unknown) {
    const params = parseParams(commandParamsSchemas.resize, rawParams);
    this.deps.requireSession(params.sessionId);
    const entry = this.requireLive(params.sessionId, params.processId);
    if (!entry.tty) throw new AcpError(AcpErrorCode.InvalidParams, "The command has no terminal to resize.", { reason: "not_a_terminal" });
    const control = entry.child.stdio[PTY_HELPER_CONTROL_FD] as NodeJS.WritableStream | null | undefined;
    if (!control) throw new AcpError(AcpErrorCode.InternalError, "The terminal cannot be resized.");
    await new Promise<void>((resolveWrite) => control.write(`R ${params.rows} ${params.cols}\n`, () => resolveWrite()));
    return {};
  }

  async terminate(rawParams: unknown) {
    const params = parseParams(commandParamsSchemas.terminate, rawParams);
    this.deps.requireSession(params.sessionId);
    this.requireLive(params.sessionId, params.processId).terminate();
    return {};
  }

  closeSession(sessionId: string): void {
    for (const entry of this.live.values()) if (entry.sessionId === sessionId) entry.terminate();
  }

  dispose(): void {
    for (const entry of this.live.values()) entry.terminate();
  }

  get liveCount(): number {
    return this.live.size;
  }
}
