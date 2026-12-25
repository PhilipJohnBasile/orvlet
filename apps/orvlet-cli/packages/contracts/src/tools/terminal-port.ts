// ============================================================
// Interactive terminal port - PTY sessions owned by the execution adapter (specs/interactive-terminals.md)
// ============================================================

import type { ShellEnvironmentPolicy } from "@orvlet/shared/shell-environment";
import type {
  ExecutionEnvOverlay,
  ExecutionPort,
  ExecutionSandboxPolicy,
} from "../interfaces/execution.port.js";
import type { TraceContext } from "../tracing/tracer.js";

/** Named keys TerminalWrite can send instead of text. */
export const INTERACTIVE_TERMINAL_KEYS = [
  "enter",
  "tab",
  "escape",
  "up",
  "down",
  "left",
  "right",
  "backspace",
  "ctrl-c",
  "ctrl-d",
  "ctrl-z",
] as const;

export type InteractiveTerminalKey = (typeof INTERACTIVE_TERMINAL_KEYS)[number];

/** Bytes each named key sends to the terminal. */
export const INTERACTIVE_TERMINAL_KEY_SEQUENCES: Readonly<Record<InteractiveTerminalKey, string>> = {
  enter: "\r",
  tab: "\t",
  escape: "\u001b",
  up: "\u001b[A",
  down: "\u001b[B",
  right: "\u001b[C",
  left: "\u001b[D",
  backspace: "\u007f",
  "ctrl-c": "\u0003",
  "ctrl-d": "\u0004",
  "ctrl-z": "\u001a",
};

export interface InteractiveTerminalStartRequest {
  /** Shell command line run as `<shell> -c <command>`. */
  command: string;
  /** Absolute working folder. */
  cwd: string;
  cols: number;
  rows: number;
  /** POSIX shell to run the command with; the adapter picks one when absent. */
  shell?: string;
  env?: ExecutionEnvOverlay;
  sandbox?: ExecutionSandboxPolicy;
  /** Replaces the workspace's shell environment policy (specs/subagent-isolation.md). */
  environmentPolicy?: ShellEnvironmentPolicy;
  /** `sessionId` owns the terminal; `attributes.toolCallId` names the log file. */
  trace?: TraceContext;
}

export interface InteractiveTerminalWait {
  /** JavaScript regular expression source; the wait ends when unread output matches it. */
  waitFor?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

export type InteractiveTerminalStatus = "running" | "exited" | "stopped";

export interface InteractiveTerminalOutput {
  terminalId: string;
  status: InteractiveTerminalStatus;
  /** Plain text printed since the previous result (escape sequences removed), tail-capped. */
  output: string;
  /** Bytes of this result's output left out before the returned tail. */
  omittedBytes: number;
  /** Unread bytes dropped because the unread buffer was full. */
  droppedBytes: number;
  /** Present when `waitFor` was given. */
  matched?: boolean;
  /** The wait ended at its timeout while the program was still running. */
  timedOut: boolean;
  exitCode?: number;
  signal?: string;
  pid?: number;
  /** Log file with the whole cleaned output (capped). */
  outputPath?: string;
  startedAt: Date;
  /** The session's command, for display. */
  command: string;
}

/** One terminal of a session as listed by TerminalList (row 2841); never the output. */
export interface InteractiveTerminalSummary {
  terminalId: string;
  status: InteractiveTerminalStatus;
  command: string;
  startedAt: Date;
  pid?: number;
  exitCode?: number;
  signal?: string;
}

export interface InteractiveTerminalPort {
  startTerminal(
    request: InteractiveTerminalStartRequest,
    wait: InteractiveTerminalWait,
  ): Promise<InteractiveTerminalOutput>;
  writeTerminal(
    terminalId: string,
    sessionId: string,
    data: string,
    wait: InteractiveTerminalWait,
  ): Promise<InteractiveTerminalOutput>;
  readTerminal(
    terminalId: string,
    sessionId: string,
    wait: InteractiveTerminalWait,
  ): Promise<InteractiveTerminalOutput>;
  closeTerminal(terminalId: string, sessionId: string): Promise<InteractiveTerminalOutput>;
  /** The terminals this session started, running or finished and not yet closed (row 2841); absent on ports without it. */
  listTerminals?(sessionId: string): InteractiveTerminalSummary[];
  /** Stops every running terminal of a session; resolves with the number stopped. */
  stopInteractiveTerminals(sessionId: string): Promise<number>;
}

export function supportsInteractiveTerminals(
  port: ExecutionPort | undefined,
): port is ExecutionPort & InteractiveTerminalPort {
  const candidate = port as Partial<InteractiveTerminalPort> | undefined;
  return (
    typeof candidate?.startTerminal === "function" &&
    typeof candidate.writeTerminal === "function" &&
    typeof candidate.readTerminal === "function" &&
    typeof candidate.closeTerminal === "function" &&
    typeof candidate.stopInteractiveTerminals === "function"
  );
}

const PROGRAM_NAME_MAX_CHARS = 32;
const ENV_ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/u;
const TERMINAL_ID_PATTERN = /^term_([A-Za-z0-9.+-]{1,32})_[0-9a-f]{12}$/u;

/**
 * Program a terminal command starts, for rules and prompts: the first word after `VAR=value`
 * assignments, without its folder, limited to letters, digits, `.`, `+` and `-`.
 */
export function terminalProgramName(command: string): string {
  const words = command.trim().split(/\s+/u);
  const word = words.find((candidate) => candidate.length > 0 && !ENV_ASSIGNMENT.test(candidate)) ?? "";
  const base = word.replace(/^["']|["']$/gu, "").split("/").pop() ?? "";
  const cleaned = base.replace(/[^A-Za-z0-9.+-]/gu, "").slice(0, PROGRAM_NAME_MAX_CHARS);
  return cleaned.length > 0 ? cleaned : "shell";
}

/** Terminal ids carry the program: `term_<program>_<12 hex digits>`. */
export function createTerminalId(command: string, randomHex: string): string {
  return `term_${terminalProgramName(command)}_${randomHex.replace(/[^0-9a-f]/gu, "").slice(0, 12).padEnd(12, "0")}`;
}

/** The program named in a terminal id, or undefined for anything that is not a terminal id. */
export function terminalProgramFromId(terminalId: string): string | undefined {
  return TERMINAL_ID_PATTERN.exec(terminalId)?.[1];
}
