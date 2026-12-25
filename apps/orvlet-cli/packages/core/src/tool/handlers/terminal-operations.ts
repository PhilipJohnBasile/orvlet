import { terminalInputTracker } from "../terminal-input-tracker.js";
import {
  CoreErrorType,
  INTERACTIVE_TERMINAL_KEY_SEQUENCES,
  TERMINAL_CLOSE_TOOL_NAME,
  TERMINAL_LIST_TOOL_NAME,
  TERMINAL_MAX_WAIT_MS,
  TERMINAL_READ_TOOL_NAME,
  TERMINAL_START_TOOL_NAME,
  TERMINAL_WRITE_TOOL_NAME,
  TerminalCloseInputSchema,
  TerminalListInputSchema,
  type TerminalListOutput,
  TerminalReadInputSchema,
  TerminalStartInputSchema,
  TerminalWriteInputSchema,
  createCoreError,
  supportsInteractiveTerminals,
  type ExecutionPort,
  type InteractiveTerminalOutput,
  type InteractiveTerminalPort,
  type InteractiveTerminalWait,
  type TerminalToolOutput,
  type TraceContext,
} from "@orvlet/contracts";
import { resolveToolWorkingDirectory } from "../path-policy.js";
import type { ToolExecutionContext } from "../types.js";
import {
  privateStateGuardFor,
  applyVmIsolation,
  assertLeavingSandboxAllowed,
  assertSandboxStillApplies,
  resolveBashSandboxEnforcement,
  resolveCommandSandboxState,
} from "./bash-command-sandbox.js";
import {
  DEFAULT_COLS,
  DEFAULT_ROWS,
  DEFAULT_START_WAIT_MS,
  DEFAULT_WAIT_MS,
} from "./terminal-policy.js";

export async function startHandler(input: unknown, context: ToolExecutionContext): Promise<TerminalToolOutput> {
  const parsed = TerminalStartInputSchema.parse(input);
  const port = requirePort(context, TERMINAL_START_TOOL_NAME);
  const sandboxState = await resolveCommandSandboxState(context);
  // Managed requirements and the restricted profile decide whether a terminal may leave the sandbox
  // or run where it cannot be enforced (specs/managed-policy.md, specs/restricted-profile.md).
  assertLeavingSandboxAllowed(parsed, context, sandboxState);
  assertSandboxStillApplies(parsed, context, sandboxState);
  // A terminal outlives the turn, so it never gets the turn's RequestPermissions grants
  // (specs/request-permissions-tool.md).
  // VM isolation (specs/isolated-vm-workspace-v153-row-736.md) uses the same execution route as Bash.
  const enforcement = applyVmIsolation(
    parsed,
    context,
    sandboxState,
    resolveBashSandboxEnforcement(parsed, { ...context, turnSandboxGrants: undefined }, sandboxState),
    TERMINAL_START_TOOL_NAME,
  );
  const cwd = resolveToolWorkingDirectory(parsed.cwd, {
    operation: "execute",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  const shell = context.bashShellSelection;
  const posixShell =
    shell?.path && shell.dialect === "posix" ? shell.path : undefined;
  const result = await port.startTerminal(
    {
      command: parsed.command,
      cwd,
      cols: parsed.cols ?? DEFAULT_COLS,
      rows: parsed.rows ?? DEFAULT_ROWS,
      ...(posixShell ? { shell: posixShell } : {}),
      sandbox: {
        enabled: parsed.dangerouslyDisableSandbox !== true,
        ...(parsed.dangerouslyDisableSandbox ? { dangerouslyDisableSandbox: true } : {}),
        // The private-state guard stays on unless the user turned it off for this project.
        ...(privateStateGuardFor(sandboxState) ? { privateStateGuard: true } : {}),
        // The terminal has no per-request network proxy; an allowlist becomes "no network".
        ...(enforcement
          ? {
              enforcement:
                enforcement.network === "allowlist" ? { ...enforcement, network: "off" as const } : enforcement,
            }
          : {}),
      },
      trace: traceOf(context, TERMINAL_START_TOOL_NAME),
    },
    waitOf(parsed, context, DEFAULT_START_WAIT_MS),
  );
  // The shell policy reviews later input in the context of this session.
  terminalInputTracker.recordStart(
    String(context.sessionId),
    result.terminalId,
    parsed.command,
    parsed.dangerouslyDisableSandbox === true,
  );
  const output = toToolOutput(result);
  // A running session becomes a background task (Background tasks pane, Stop, notification).
  return result.status === "running"
    ? {
        ...output,
        status: "backgrounded",
        backgroundTaskId: result.terminalId,
        ...(result.outputPath ? { rawOutputPath: result.outputPath, persistedOutputPath: result.outputPath } : {}),
      }
    : output;
}

export async function writeHandler(input: unknown, context: ToolExecutionContext): Promise<TerminalToolOutput> {
  const parsed = TerminalWriteInputSchema.parse(input);
  const port = requirePort(context, TERMINAL_WRITE_TOOL_NAME);
  const data = writeData(parsed);
  const sessionId = String(context.sessionId);
  let result: InteractiveTerminalOutput;
  try {
    result = await port.writeTerminal(parsed.terminal_id, sessionId, data, waitOf(parsed, context, DEFAULT_WAIT_MS));
  } catch (error) {
    // The input may have reached the terminal before the failure.
    terminalInputTracker.markUnknown(sessionId, parsed.terminal_id);
    throw error;
  }
  terminalInputTracker.recordWrite(sessionId, parsed.terminal_id, parsed);
  return toToolOutput(result);
}

export async function readHandler(input: unknown, context: ToolExecutionContext): Promise<TerminalToolOutput> {
  const parsed = TerminalReadInputSchema.parse(input);
  const port = requirePort(context, TERMINAL_READ_TOOL_NAME);
  const result = await port.readTerminal(
    parsed.terminal_id,
    String(context.sessionId),
    waitOf(parsed, context, DEFAULT_WAIT_MS),
  );
  return toToolOutput(result);
}

export async function closeHandler(input: unknown, context: ToolExecutionContext): Promise<TerminalToolOutput> {
  const parsed = TerminalCloseInputSchema.parse(input);
  const port = requirePort(context, TERMINAL_CLOSE_TOOL_NAME);
  const result = await port.closeTerminal(parsed.terminal_id, String(context.sessionId));
  terminalInputTracker.forget(String(context.sessionId), parsed.terminal_id);
  return toToolOutput(result);
}

/** TerminalList (row 2841): the terminals this session started, with status and command but never output. */
export async function listHandler(input: unknown, context: ToolExecutionContext): Promise<TerminalListOutput> {
  TerminalListInputSchema.parse(input);
  const port = requirePort(context, TERMINAL_LIST_TOOL_NAME);
  const terminals = port.listTerminals?.(String(context.sessionId)) ?? [];
  return {
    terminals: terminals.map((terminal) => ({
      terminalId: terminal.terminalId,
      status: terminal.status,
      command: terminal.command.slice(0, 500),
      startedAt: terminal.startedAt.toISOString(),
      ...(terminal.pid === undefined ? {} : { pid: terminal.pid }),
      ...(terminal.exitCode === undefined ? {} : { exitCode: terminal.exitCode }),
      ...(terminal.signal === undefined ? {} : { signal: terminal.signal }),
    })),
  };
}

/** Model-visible text for TerminalList. */
export function formatTerminalListContent(value: unknown): string {
  const { terminals } = value as TerminalListOutput;
  if (terminals.length === 0) return "No terminals are open in this session.";
  return [
    `${terminals.length} terminal${terminals.length === 1 ? "" : "s"} in this session (close one with TerminalClose):`,
    ...terminals.map((terminal) => {
      const state =
        terminal.status === "running"
          ? "running"
          : terminal.status === "stopped"
            ? `stopped${terminal.signal ? ` (${terminal.signal})` : ""}`
            : `exited${terminal.exitCode === undefined ? "" : ` with code ${terminal.exitCode}`}`;
      return `- ${terminal.terminalId}: ${state}; started ${terminal.startedAt}; command: ${terminal.command}`;
    }),
  ].join("\n");
}

export function writeData(input: { input?: string; key?: string; submit?: boolean }): string {
  if (input.key) {
    return INTERACTIVE_TERMINAL_KEY_SEQUENCES[input.key as keyof typeof INTERACTIVE_TERMINAL_KEY_SEQUENCES];
  }
  const text = (input.input ?? "").replace(/\r?\n/gu, "\r");
  return input.submit === false ? text : `${text}\r`;
}

function waitOf(
  input: { wait_for?: string; timeout_ms?: number },
  context: ToolExecutionContext,
  defaultMs: number,
): InteractiveTerminalWait {
  return {
    timeoutMs: Math.min(input.timeout_ms ?? defaultMs, TERMINAL_MAX_WAIT_MS),
    ...(input.wait_for ? { waitFor: input.wait_for } : {}),
    signal: context.abortSignal,
  };
}

function requirePort(
  context: ToolExecutionContext,
  toolName: string,
): ExecutionPort & InteractiveTerminalPort {
  const port = context.executionPort;
  if (!supportsInteractiveTerminals(port)) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      "Interactive terminals are not available in this runtime.",
      { context: { toolCallId: context.toolCallId, toolName }, recoverable: false },
    );
  }
  return port;
}

function traceOf(context: ToolExecutionContext, toolName: string): TraceContext {
  return {
    traceId: context.traceId,
    spanId: context.spanId,
    parentSpanId: context.parentSpanId,
    sessionId: context.sessionId,
    turnId: context.turnId,
    attributes: { toolCallId: context.toolCallId, toolName },
  } as unknown as TraceContext;
}

function toToolOutput(result: InteractiveTerminalOutput): TerminalToolOutput {
  return {
    terminalId: result.terminalId,
    status: result.status,
    programStatus: result.status,
    output: result.output,
    omittedBytes: result.omittedBytes,
    droppedBytes: result.droppedBytes,
    ...(result.matched === undefined ? {} : { matched: result.matched }),
    timedOut: result.timedOut,
    ...(result.exitCode === undefined ? {} : { exitCode: result.exitCode }),
    ...(result.signal === undefined ? {} : { signal: result.signal }),
    command: result.command,
  };
}

/** Model-visible text: a status line, then the output. */
export function formatTerminalModelContent(value: unknown): string {
  const output = value as TerminalToolOutput;
  const lines: string[] = [];
  const status =
    output.programStatus === "running"
      ? output.timedOut
        ? output.matched === false
          ? "still running; wait_for did not match before the timeout"
          : "still running; waiting timed out"
        : "running"
      : output.programStatus === "stopped"
        ? `stopped${output.signal ? ` (${output.signal})` : ""}`
        : `exited${output.exitCode === undefined ? "" : ` with code ${output.exitCode}`}${output.signal ? ` (${output.signal})` : ""}`;
  lines.push(`Terminal ${output.terminalId}: ${status}.`);
  if (output.droppedBytes > 0) lines.push(`[${output.droppedBytes} bytes of earlier output were dropped]`);
  if (output.omittedBytes > 0) {
    lines.push(`[${output.omittedBytes} bytes before this output were left out; the log file has them]`);
  }
  lines.push(output.output.length > 0 ? output.output : "(no new output)");
  return lines.join("\n");
}

// ── Permissions ──
