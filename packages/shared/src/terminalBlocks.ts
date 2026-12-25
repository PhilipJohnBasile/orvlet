/**
 * Semantic terminal command blocks and actions.
 * Tracks command execution boundaries, outputs, status, and navigation for terminal blocks.
 */

export type CommandBlockStatus = "running" | "success" | "failed" | "interrupted";

export interface TerminalCommandBlock {
  id: string;
  sessionId: string;
  command: string;
  workingDirectory?: string;
  startedAt: string;
  completedAt?: string;
  exitCode?: number;
  status: CommandBlockStatus;
  output: string;
  lineCount: number;
  byteCount: number;
}

export interface TerminalBlockFilterOptions {
  query?: string;
  status?: CommandBlockStatus;
  limit?: number;
}

export interface BlockExportOptions {
  includeCommand?: boolean;
  includeTimestamps?: boolean;
  includeExitCode?: boolean;
}

/**
 * Creates a new running command block for a terminal session.
 */
export function createTerminalBlock(
  sessionId: string,
  command: string,
  workingDirectory?: string,
  idOverride?: string,
): TerminalCommandBlock {
  const id = idOverride || `blk-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  return {
    id,
    sessionId,
    command: command.trim(),
    workingDirectory,
    startedAt: new Date().toISOString(),
    status: "running",
    output: "",
    lineCount: 0,
    byteCount: 0,
  };
}

/**
 * Appends output chunk to an active command block.
 */
export function appendBlockOutput(
  block: TerminalCommandBlock,
  chunk: string,
): TerminalCommandBlock {
  if (!chunk) return block;

  const newOutput = block.output + chunk;
  const newlineMatches = (newOutput.match(/\n/g) || []).length;
  const lineCount =
    newOutput.length === 0 ? 0 : newOutput.endsWith("\n") ? newlineMatches : newlineMatches + 1;

  return {
    ...block,
    output: newOutput,
    lineCount,
    byteCount: new TextEncoder().encode(newOutput).byteLength,
  };
}

/**
 * Finalizes a terminal command block with an exit status code.
 */
export function finalizeTerminalBlock(
  block: TerminalCommandBlock,
  exitCode?: number,
  interrupted = false,
): TerminalCommandBlock {
  let status: CommandBlockStatus = "success";
  if (interrupted) {
    status = "interrupted";
  } else if (typeof exitCode === "number" && exitCode !== 0) {
    status = "failed";
  }

  return {
    ...block,
    completedAt: new Date().toISOString(),
    exitCode: typeof exitCode === "number" ? exitCode : (status === "failed" ? 1 : 0),
    status,
  };
}

/**
 * Filters terminal blocks by query string and/or status.
 */
export function filterTerminalBlocks(
  blocks: TerminalCommandBlock[],
  options: TerminalBlockFilterOptions = {},
): TerminalCommandBlock[] {
  let result = [...blocks];

  if (options.status) {
    result = result.filter((b) => b.status === options.status);
  }

  if (options.query && options.query.trim()) {
    const q = options.query.trim().toLowerCase();
    result = result.filter(
      (b) =>
        b.command.toLowerCase().includes(q) ||
        b.output.toLowerCase().includes(q) ||
        (b.workingDirectory && b.workingDirectory.toLowerCase().includes(q)),
    );
  }

  if (typeof options.limit === "number" && options.limit > 0) {
    result = result.slice(-options.limit);
  }

  return result;
}

/**
 * Exports a command block formatted as text for clipboard or sharing.
 */
export function exportBlockAsText(
  block: TerminalCommandBlock,
  options: BlockExportOptions = {},
): string {
  const {
    includeCommand = true,
    includeTimestamps = true,
    includeExitCode = true,
  } = options;

  const lines: string[] = [];

  if (includeCommand) {
    const cwdSuffix = block.workingDirectory ? ` (${block.workingDirectory})` : "";
    lines.push(`$ ${block.command}${cwdSuffix}`);
  }

  if (includeTimestamps) {
    const started = block.startedAt;
    const completed = block.completedAt ? ` -> ${block.completedAt}` : "";
    lines.push(`[Time: ${started}${completed}]`);
  }

  if (includeExitCode && typeof block.exitCode === "number") {
    lines.push(`[Exit Code: ${block.exitCode} (${block.status})]`);
  }

  if (lines.length > 0) {
    lines.push("---");
  }

  lines.push(block.output);

  return lines.join("\n");
}

/**
 * Simple heuristic detector for command boundaries in shell stream.
 * Detects OSC 133 semantic prompt escapes or explicit carriage returns/newlines.
 */
export function parseSemanticPromptBoundary(data: string): {
  isPromptBoundary: boolean;
  code?: string;
} {
  // OSC 133 ; A ST = command start / prompt start
  // OSC 133 ; B ST = command prompt end / input start
  // OSC 133 ; C ST = command executed / output start
  // OSC 133 ; D [; exitcode] ST = command completed
  if (data.includes("\x1b]133;A\x07") || data.includes("\x1b]133;A\x1b\\")) {
    return { isPromptBoundary: true, code: "A" };
  }
  if (data.includes("\x1b]133;C\x07") || data.includes("\x1b]133;C\x1b\\")) {
    return { isPromptBoundary: true, code: "C" };
  }
  if (data.includes("\x1b]133;D")) {
    return { isPromptBoundary: true, code: "D" };
  }
  return { isPromptBoundary: false };
}

/**
 * Status of a finished command: 0 (or no exit code reported) succeeded, 130 (Ctrl+C) was
 * interrupted, any other code failed.
 */
export function blockStatusForExitCode(exitCode: number | null | undefined): Exclude<CommandBlockStatus, "running"> {
  if (exitCode === null || exitCode === undefined) return "success";
  if (exitCode === 130) return "interrupted";
  return exitCode === 0 ? "success" : "failed";
}

/** Text for the clipboard: the command, its output, or both (`$ command` then the output). */
export function formatBlockForCopy(command: string, output: string, mode: "command" | "output" | "both"): string {
  if (mode === "command") return command;
  if (mode === "output") return output;
  return output ? `$ ${command}\n${output}` : `$ ${command}`;
}
