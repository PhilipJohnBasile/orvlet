// Client-side terminals for an external agent (specs/external-agents.md, "Client terminals", row 3099).
// An ACP agent that sees `terminal: true` asks the client to run its commands (`terminal/create`,
// `output`, `wait_for_exit`, `kill`, `release`). Every command is approved by the user first, runs with
// a scrubbed environment in the task's folder, keeps only a bounded output tail and dies with the session.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ExternalAgentToolCallState, ExternalAgentTurnHandlers } from "@orvlet/contracts";
import { asRecord } from "./acp-wire.js";
import { JsonRpcResponseError } from "./json-rpc-peer.js";

const DEFAULT_OUTPUT_LIMIT = 256 * 1024;
const MAX_TERMINALS = 8;

export interface TerminalExit {
  exitCode: number | null;
  signal: string | null;
}

interface TerminalRecord {
  child: ChildProcess;
  output: string;
  truncated: boolean;
  limit: number;
  exit?: TerminalExit;
  exited: Promise<TerminalExit>;
  /** The tool row this command is shown as in the task (row 3099). */
  toolCall: ExternalAgentToolCallState;
}

export interface AcpTerminalOptions {
  /** The task's working folder: a terminal never starts outside it. */
  cwd: string;
  /** The environment a command starts with (never the full Orvlet environment). */
  baseEnv: Record<string, string>;
  /**
   * Prepares the command under the task's command sandbox (row 3099): the wrapped program, extra variables the sandbox needs (merged into
   * the command's environment) and a release called when the command ends. Throws to refuse the command (nothing is run).
   */
  sandbox?: (input: { command: string; args: string[]; cwd: string }) => Promise<{ command: string; args: string[]; env?: Record<string, string>; release?: () => void }>;
  /** Asks the user; false denies. The tool call shows the command line. */
  approve(toolCall: ExternalAgentToolCallState, signal: AbortSignal): Promise<boolean>;
  /**
   * Reports the command's tool row to the task timeline (row 3099): running on spawn, then completed
   * or failed with the output and exit status. The approval created the row; these update it.
   */
  onToolCall?(toolCall: ExternalAgentToolCallState): void;
  signal: AbortSignal;
}

export class AcpTerminals {
  private readonly terminals = new Map<string, TerminalRecord>();

  constructor(private readonly options: AcpTerminalOptions) {}

  async handle(method: string, params: unknown): Promise<unknown> {
    const record = asRecord(params);
    switch (method) {
      case "terminal/create":
        return this.create(record);
      case "terminal/output": {
        const terminal = this.find(record);
        return { output: terminal.output, truncated: terminal.truncated, ...(terminal.exit ? { exitStatus: terminal.exit } : {}) };
      }
      case "terminal/wait_for_exit":
        return await this.find(record).exited;
      case "terminal/kill": {
        const terminal = this.find(record);
        if (!terminal.exit) terminal.child.kill("SIGKILL");
        return {};
      }
      case "terminal/release": {
        const id = String(record.terminalId);
        const terminal = this.terminals.get(id);
        if (terminal && !terminal.exit) terminal.child.kill("SIGKILL");
        this.terminals.delete(id);
        return {};
      }
      default:
        throw new JsonRpcResponseError(-32601, `Method not found: ${method}`);
    }
  }

  /** One update of the command's visible tool row (row 3099); a broken timeline never fails the command. */
  private report(toolCall: ExternalAgentToolCallState, status: ExternalAgentToolCallState["status"], text?: string): void {
    try {
      this.options.onToolCall?.({ ...toolCall, status, content: text ? [{ type: "text", text }] : [] });
    } catch {
      // The row is display only; the agent still gets its output and exit status over ACP.
    }
  }

  private find(record: Record<string, unknown>): TerminalRecord {
    const terminal = this.terminals.get(String(record.terminalId));
    if (!terminal) throw new JsonRpcResponseError(-32602, "Unknown terminal.");
    return terminal;
  }

  private async create(params: Record<string, unknown>): Promise<unknown> {
    const command = typeof params.command === "string" ? params.command : "";
    if (!command) throw new JsonRpcResponseError(-32602, "A terminal needs a command.");
    if (this.terminals.size >= MAX_TERMINALS) throw new JsonRpcResponseError(-32000, "Too many terminals are open.");
    const args = Array.isArray(params.args) ? params.args.filter((arg): arg is string => typeof arg === "string") : [];
    const cwd = typeof params.cwd === "string" && params.cwd ? params.cwd : this.options.cwd;
    if (!isInside(this.options.cwd, cwd)) throw new JsonRpcResponseError(-32602, "A terminal can only run inside the task's folder.");
    const extra = Array.isArray(params.env)
      ? Object.fromEntries(params.env.flatMap((entry) => (typeof asRecord(entry).name === "string" && typeof asRecord(entry).value === "string" ? [[asRecord(entry).name as string, asRecord(entry).value as string]] : [])))
      : {};
    const commandLine = [command, ...args].join(" ");
    const toolCall: ExternalAgentToolCallState = {
      id: `terminal-${randomUUID()}`,
      title: commandLine,
      kind: "execute",
      status: "pending",
      content: [],
      locations: [],
      rawInput: { command, args, cwd },
    };
    const allowed = await this.options.approve(toolCall, this.options.signal);
    if (!allowed) {
      this.report(toolCall, "failed", "The user denied this command. Nothing was run.");
      throw new JsonRpcResponseError(-32000, "The user denied this command.");
    }
    let launch: { command: string; args: string[]; env?: Record<string, string>; release?: () => void } = { command, args };
    if (this.options.sandbox) {
      try {
        launch = await this.options.sandbox({ command, args, cwd });
      } catch (error) {
        const message = error instanceof Error ? error.message : "The command sandbox refused this command. Nothing was run.";
        this.report(toolCall, "failed", message);
        throw new JsonRpcResponseError(-32000, message);
      }
    }
    const child = spawn(launch.command, launch.args, { cwd, env: { ...this.options.baseEnv, ...extra, ...launch.env }, stdio: ["ignore", "pipe", "pipe"] });
    child.once("close", () => launch.release?.());
    const limit = typeof params.outputByteLimit === "number" && params.outputByteLimit > 0 ? Math.min(params.outputByteLimit, DEFAULT_OUTPUT_LIMIT) : DEFAULT_OUTPUT_LIMIT;
    const terminal: TerminalRecord = { child, output: "", truncated: false, limit, exited: undefined as never, toolCall };
    this.report(toolCall, "in_progress");
    const append = (chunk: Buffer) => {
      terminal.output += chunk.toString("utf8");
      if (Buffer.byteLength(terminal.output) > terminal.limit) {
        terminal.truncated = true;
        terminal.output = terminal.output.slice(-terminal.limit);
      }
    };
    child.stdout?.on("data", append);
    child.stderr?.on("data", append);
    terminal.exited = new Promise<TerminalExit>((resolve) => {
      const finish = (exit: TerminalExit) => {
        if (terminal.exit) {
          resolve(terminal.exit);
          return;
        }
        terminal.exit = exit;
        const statusLine = exit.signal
          ? `[killed by signal ${exit.signal}]`
          : exit.exitCode === null
            ? "[did not start]"
            : `[exit code ${exit.exitCode}]`;
        const output = terminal.output && !terminal.output.endsWith("\n") ? `${terminal.output}\n` : terminal.output;
        this.report(toolCall, exit.exitCode === 0 && !exit.signal ? "completed" : "failed", `${output}${statusLine}`);
        resolve(terminal.exit);
      };
      child.on("error", (error) => {
        append(Buffer.from(`${error.message}\n`));
        finish({ exitCode: null, signal: null });
      });
      child.on("close", (code, signal) => finish({ exitCode: code, signal }));
    });
    const id = randomUUID();
    this.terminals.set(id, terminal);
    return { terminalId: id };
  }

  /** Kills every command still running. Called when the prompt ends or the session closes. */
  dispose(): void {
    for (const terminal of this.terminals.values()) if (!terminal.exit) terminal.child.kill("SIGKILL");
    this.terminals.clear();
  }
}

function isInside(root: string, target: string): boolean {
  const normalize = (path: string) => path.replace(/\/+$/u, "");
  const a = normalize(root);
  const b = normalize(target);
  return b === a || b.startsWith(`${a}/`);
}

/** The running prompt a terminal request belongs to (the connection's active prompt). */
interface TerminalPrompt {
  sessionId: string;
  handlers: ExternalAgentTurnHandlers;
  controller: AbortController;
}

/** Creates the prompt's terminals on first use, answers `terminal/*` for the running prompt only. */
export class AcpTerminalRouter {
  private terminals: AcpTerminals | undefined;
  private prompt: TerminalPrompt | undefined;

  constructor(private readonly options: Omit<AcpTerminalOptions, "approve" | "signal">) {}

  async route(method: string, params: unknown, active: TerminalPrompt | undefined): Promise<unknown> {
    if (!active || asRecord(params).sessionId !== active.sessionId || active.controller.signal.aborted) {
      throw new JsonRpcResponseError(-32000, "No prompt is running for this terminal.");
    }
    if (this.prompt !== active) {
      // A new prompt gets fresh terminals, approvals and abort signal; the old ones are killed.
      this.terminals?.dispose();
      this.terminals = undefined;
      this.prompt = active;
    }
    this.terminals ??= new AcpTerminals({
      ...this.options,
      signal: active.controller.signal,
      // The command's row in the task timeline (row 3099): ordinary tool-call updates on this prompt.
      onToolCall: (toolCall) => active.handlers.onUpdate({ type: "tool_call", toolCall }),
      approve: async (toolCall, signal) => {
        try {
          return (await active.handlers.requestPermission({ toolCall, hasAllowOnce: true }, signal)) === "allow_once";
        } catch {
          return false;
        }
      },
    });
    return this.terminals.handle(method, params);
  }

  dispose(): void {
    this.terminals?.dispose();
  }
}
