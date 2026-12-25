import type { ExecutionResult } from "@orvlet/contracts";
import type { ToolInputValidationContext, ToolInputValidationResult } from "../types.js";
import { supportsBashBackgroundLifecycle } from "./bash-background-lifecycle.js";
import {
  analyzeBashCommand,
  isBashCommandPermissionSafe,
  splitTopLevelBashCommands,
} from "./bash-command-parser.js";
import {
  analysisContainsGitAndDirectoryChange,
  analysisContainsGitCommand,
  isGitRuntimeContextUnsafe,
  type BashReadonlyRuntimeContext,
} from "./bash-git-runtime-safety.js";
import {
  evaluateBashReadonlyPolicy,
  hasKnownBashWriteOption,
  isSedInPlaceOption,
} from "./bash-readonly-policy.js";
const BASH_SEMANTIC_NEUTRAL_COMMANDS = new Set(["", ":", "echo", "false", "printf", "true"]);
const BASH_SILENT_COMMANDS = new Set([
  "cd",
  "chgrp",
  "chmod",
  "chown",
  "cp",
  "export",
  "ln",
  "mkdir",
  "mv",
  "rm",
  "rmdir",
  "touch",
  "unset",
  "wait",
]);
const SEMANTIC_NON_ERROR_MESSAGES = new Set([
  "Condition is false",
  "Files differ",
  "No matches found",
  "Some directories were inaccessible",
]);
const SEMANTIC_NO_MATCH_COMMANDS = new Set(["egrep", "fgrep", "grep", "rg"]);

export function isRuntimeReadOnlyBashCommand(
  command: string,
  context?: BashReadonlyRuntimeContext,
): boolean {
  const analysis = analyzeBashCommand(command);
  if (!isBashCommandPermissionSafe(analysis)) return false;
  if (analysis.commands.length === 0) return false;
  if (analysisContainsGitAndDirectoryChange(analysis.commands)) return false;
  if (analysisContainsGitCommand(analysis.commands) && isGitRuntimeContextUnsafe(context))
    return false;

  let hasReadOnlyCommand = false;

  for (const commandPart of analysis.commands) {
    if (hasKnownBashWriteOption(commandPart)) return false;

    const policyResult = evaluateBashReadonlyPolicy(commandPart);
    if (policyResult === false) return false;
    if (policyResult === true) {
      hasReadOnlyCommand = true;
      continue;
    }

    return false;
  }

  return hasReadOnlyCommand;
}

export function isSedInPlaceBashCommand(command: string): boolean {
  const analysis = analyzeBashCommand(command);
  if (analysis.hasParseErrors) return false;
  return analysis.commands.some(
    (commandPart) => commandPart.name === "sed" && commandPart.argv.some(isSedInPlaceOption),
  );
}

export function isSilentBashCommand(command: string): boolean {
  const analysis = analyzeBashCommand(command);
  if (analysis.hasParseErrors || analysis.hasUnsupportedSyntax || analysis.hasDynamicWords)
    return false;
  if (analysis.commands.length === 0) return false;

  let hasNonFallbackCommand = false;

  for (const commandPart of analysis.commands) {
    const commandName = commandPart.name;
    if (!commandName) continue;
    if (commandPart.operatorBefore === "||" && BASH_SEMANTIC_NEUTRAL_COMMANDS.has(commandName)) {
      continue;
    }

    hasNonFallbackCommand = true;
    if (!BASH_SILENT_COMMANDS.has(commandName)) return false;
  }

  return hasNonFallbackCommand;
}

export function interpretBashReturnCode(
  command: string,
  result: Pick<ExecutionResult, "error" | "exitCode" | "signal" | "status">,
): string | undefined {
  if (result.error?.type === "memory_limit") return result.error.message;
  if (result.error?.type === "output_limit") {
    return "Command stopped because output exceeded the configured limit";
  }
  if (result.status === "timed_out") return "Command timed out";
  if (result.status === "cancelled") return "Command was cancelled";
  if (result.status === "spawn_error") return "Command failed to start";
  if (result.exitCode !== undefined && result.exitCode !== 0) {
    const semantic = semanticNonErrorExit(command, result.exitCode);
    return semantic ?? `Command exited with code ${result.exitCode}`;
  }
  if (result.signal) return `Command exited due to signal ${result.signal}`;
  return undefined;
}

function isSemanticNonErrorInterpretation(message: string | undefined): boolean {
  return message !== undefined && SEMANTIC_NON_ERROR_MESSAGES.has(message);
}

/** Both non-zero failed exits and hard timeouts (`timed_out`, exit code 143) are surfaced as provider errors. */
export function isBashProviderErrorStatus(output: {
  exitCode?: unknown;
  returnCodeInterpretation?: unknown;
  status?: unknown;
}): boolean {
  if (output.status !== "failed" && output.status !== "timed_out") return false;
  if (typeof output.exitCode !== "number" || output.exitCode === 0) return false;
  return !isSemanticNonErrorInterpretation(
    typeof output.returnCodeInterpretation === "string"
      ? output.returnCodeInterpretation
      : undefined,
  );
}

function semanticNonErrorExit(command: string, exitCode: number): string | undefined {
  if (exitCode !== 1) return undefined;
  const commandName = statusCommandNameForExitOne(command);
  return commandName === undefined ? undefined : semanticExitOneInterpretation(commandName);
}

function statusCommandNameForExitOne(command: string): string | undefined {
  const analysis = analyzeBashCommand(command);
  if (analysis.hasParseErrors || analysis.hasUnsupportedSyntax) return undefined;
  const statusCommand = analysis.commands.at(-1);
  if (statusCommand === undefined) return undefined;

  // Not because of the command line rg/grep, Then follow the following test/exit of 1 The wrong judgment No matches found.
  if (statusCommand.name === "git") {
    const gitSubcommand = gitSemanticSubcommandName(statusCommand.argv);
    if (gitSubcommand === "grep") return "grep";
    if (gitSubcommand === "diff") return "diff";
  }
  return statusCommand.name;
}

function semanticExitOneInterpretation(commandName: string): string | undefined {
  if (SEMANTIC_NO_MATCH_COMMANDS.has(commandName)) return "No matches found";
  if (commandName === "find") return "Some directories were inaccessible";
  if (commandName === "diff") return "Files differ";
  if (commandName === "test" || commandName === "[") return "Condition is false";
  return undefined;
}

function gitSemanticSubcommandName(argv: readonly string[]): string | undefined {
  for (let index = 1; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === undefined) continue;
    if (arg.startsWith("-")) {
      if (arg === "-C" || arg === "-c") index += 1;
      continue;
    }
    return arg;
  }
  return undefined;
}

// Foreground long-sleep guard (specs/tool-approvals.md).
const FOREGROUND_SLEEP_COMMAND_PATTERN = /^(?:(?:\/usr)?\/bin\/)?sleep\s+(.+)$/;
const SLEEP_DURATION_TOKEN_PATTERN = /^(?:\d+(?:\.\d*)?|\.\d+)([smhd])?$/;
const SLEEP_DURATION_MULTIPLIERS: Record<string, number> = {
  "": 1,
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
};
export const FOREGROUND_SLEEP_MIN_SECONDS = 25;
const FOREGROUND_SLEEP_ERROR_CODE = 10;

function parseSleepDurationTokenSeconds(rawToken: string): number | undefined {
  const token =
    (rawToken.startsWith('"') && rawToken.endsWith('"') && rawToken.length >= 2) ||
    (rawToken.startsWith("'") && rawToken.endsWith("'") && rawToken.length >= 2)
      ? rawToken.slice(1, -1)
      : rawToken;
  if (token === "inf" || token === "infinity") return Number.POSITIVE_INFINITY;
  const match = SLEEP_DURATION_TOKEN_PATTERN.exec(token);
  if (!match) return undefined;
  const suffix = match[1] ?? "";
  const numericText = suffix ? token.slice(0, -1) : token;
  const value = Number.parseFloat(numericText);
  const multiplier = SLEEP_DURATION_MULTIPLIERS[suffix];
  if (!Number.isFinite(value) || value < 0 || multiplier === undefined) return undefined;
  return value * multiplier;
}

function parseForegroundSleepSeconds(element: string): number | undefined {
  const match = FOREGROUND_SLEEP_COMMAND_PATTERN.exec(element.trim());
  if (!match) return undefined;
  const tokens = match[1]!.trim().split(/\s+/);
  const startIndex = tokens[0] === "--" ? 1 : 0;
  if (startIndex >= tokens.length) return undefined;
  let sum = 0;
  for (let index = startIndex; index < tokens.length; index += 1) {
    const seconds = parseSleepDurationTokenSeconds(tokens[index]!);
    if (seconds === undefined) return undefined;
    sum += seconds;
  }
  return sum;
}

function formatSleepSeconds(seconds: number): string {
  return Number.isFinite(seconds) ? Number(seconds.toFixed(3)).toString() : "infinity";
}

/**
 * Returns the refusal reason when top-level foreground `sleep` elements (supporting fractional,
 * unit-suffixed `s`/`m`/`h`/`d`, multi-operand, and cumulative chained sleeps) total >= 25s,
 * else undefined.
 */
export function describeBlockedForegroundSleep(command: string): string | undefined {
  const parts = splitTopLevelBashCommands(command);
  if (parts.length === 0) return undefined;

  let totalSeconds = 0;
  let sleepCount = 0;
  let firstSleepIndex = -1;
  for (let index = 0; index < parts.length; index += 1) {
    const seconds = parseForegroundSleepSeconds(parts[index]!);
    if (seconds === undefined) continue;
    if (firstSleepIndex < 0) firstSleepIndex = index;
    sleepCount += 1;
    totalSeconds += seconds;
  }

  if (sleepCount === 0 || totalSeconds < FOREGROUND_SLEEP_MIN_SECONDS) return undefined;

  const formattedSeconds = formatSleepSeconds(totalSeconds);
  if (sleepCount === 1 && firstSleepIndex === 0) {
    const followedBy = parts.slice(1).join(" ").trim();
    return followedBy
      ? `sleep ${formattedSeconds} followed by: ${followedBy}`
      : `standalone sleep ${formattedSeconds}`;
  }
  if (sleepCount > 1) {
    return `chained foreground sleeps totaling ${formattedSeconds}s`;
  }
  return `foreground sleep ${formattedSeconds}s`;
}

/**
 * Bash `validateInput`: refuses long foreground sleeps before hooks and permissions.
 * Allows background commands, execution ports without background lifecycle support
 * (where the advised background alternative is unavailable), and non-POSIX `legacy-shell` dialects.
 */
export function validateBashForegroundSleep(
  input: unknown,
  context: ToolInputValidationContext,
): ToolInputValidationResult {
  const { command, run_in_background } = input as {
    command?: unknown;
    run_in_background?: unknown;
  };
  const dialect = context.bashShellSelection?.dialect;
  if (
    typeof command !== "string" ||
    run_in_background === true ||
    !context.executionPort ||
    !supportsBashBackgroundLifecycle(context.executionPort) ||
    (dialect !== undefined && dialect !== "posix")
  ) {
    return { result: true };
  }
  const reason = describeBlockedForegroundSleep(command);
  if (!reason) return { result: true };
  return {
    result: false,
    errorCode: FOREGROUND_SLEEP_ERROR_CODE,
    message: `Blocked: ${reason}. Poll asynchronously by launching an until-loop with run_in_background: true (for example \`until <check>; do sleep 2; done\`) so Orvlet wakes you on exit. Use run_in_background: true for long-running commands rather than splitting waits into shorter foreground sleeps.`,
  };
}
