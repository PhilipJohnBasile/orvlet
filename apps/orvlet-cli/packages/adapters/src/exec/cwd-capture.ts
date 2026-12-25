import { mkdirSync, readFileSync, realpathSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionCommand, ExecutionRequest, ExecutionShellDialect } from "@orvlet/contracts";

interface CwdCapturePlan {
  command: ExecutionCommand;
  cwdFilePath?: string;
}

export function createCwdCapturePlan(
  request: ExecutionRequest,
  _options: {
    dialect: ExecutionShellDialect;
    platform: NodeJS.Platform;
  },
): CwdCapturePlan {
  if (request.captureCwdAfterSuccess !== true || request.command.mode !== "shell") {
    return { command: request.command };
  }

  // The isolation owner creates this private directory before launching any child command.
  const privateTemporaryRoot = request.sandbox?.enforcement?.privateTemporaryRoot;
  const cwdCaptureDir = privateTemporaryRoot ?? tmpdir();
  if (!privateTemporaryRoot) mkdirSync(cwdCaptureDir, { recursive: true });
  const cwdFilePath = join(cwdCaptureDir, `orvlet-${crypto.randomUUID()}-cwd`);

  // Every time Bash Starting a new shell; Only the end of success pwd -P Write back main process, not persistence env/alias/function.
  // default shell, hooks, background command Do not go this branch, avoid changing other implementation.
  const wrappedCommand = createPosixCwdCaptureCommand(request.command.command, cwdFilePath);

  return {
    command: {
      ...request.command,
      command: wrappedCommand,
    },
    cwdFilePath,
  };
}

function createPosixCwdCaptureCommand(command: string, cwdFilePath: string): string {
  return [
    command,
    "__orvlet_status=$?",
    `if [ "$__orvlet_status" -eq 0 ]; then pwd -P > ${shellQuote(cwdFilePath)}; fi`,
    'exit "$__orvlet_status"',
  ].join("\n");
}

export function readCapturedCwd(
  cwdFilePath: string | undefined,
  _options: { dialect: ExecutionShellDialect },
): string | undefined {
  if (!cwdFilePath) return undefined;
  try {
    const value = readFileSync(cwdFilePath, "utf8").replace(/\r?\n$/u, "");
    if (!value) return undefined;
    const stats = statSync(value);
    if (!stats.isDirectory()) return undefined;
    return realpathSync(value);
  } catch {
    return undefined;
  } finally {
    try {
      unlinkSync(cwdFilePath);
    } catch {
      // cwd Catching only affects the internal session status, cleaning failure does not affect the result of the tool.
    }
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}
