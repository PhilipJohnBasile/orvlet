// ============================================================
// RemoteExec (specs/remote-exec-environments.md)
// ============================================================
//
// Runs a command in a runner environment the user registered in ~/.orvlet/cli/environments.json.
// The handler validates input and formats the result; the ssh process runs behind RemoteExecPort.
// It asks like Bash, but with its own rule key, so a Bash rule never allows a remote command and a
// RemoteExec rule never allows another runner.

import {
  REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
  REMOTE_EXEC_MAX_MODEL_CHARS,
  REMOTE_EXEC_MAX_TIMEOUT_MS,
  REMOTE_EXEC_TOOL_NAME,
  RemoteExecInputJsonSchema,
  RemoteExecInputSchema,
  RemoteExecOutputJsonSchema,
  RemoteExecOutputSchema,
  type ModelMessageContent,
  type PermissionRuleValue,
  type RemoteExecOutput,
  type RemoteExecPort,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import type { ToolEntry, ToolInputValidationResult, ToolPermissionRulePolicy } from "../types.js";
import { remoteExecRuleContent, remoteExecRuleMatches } from "./remote-exec-rules.js";

export { remoteExecRuleContent, remoteExecRuleMatches } from "./remote-exec-rules.js";

const INVALID_INPUT_CODE = 1;

export const REMOTE_EXEC_PERMISSION: ToolPermissionSpec = {
  permission: "remote_exec",
  reason: "Runs a shell command on another machine the user registered as a runner environment",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
  ruleKey: REMOTE_EXEC_TOOL_NAME,
};

export function resolveRemoteExecRulePolicy(input: unknown): ToolPermissionRulePolicy {
  const content = remoteExecRuleContent(input);
  return {
    evaluateRules: (behavior, rules: readonly PermissionRuleValue[]) =>
      rules.some((rule) => remoteExecRuleMatches(rule.ruleContent, input, behavior)),
    suggestedPermissionUpdates: content
      ? [{ type: "addRules", behavior: "allow", rules: [{ toolName: REMOTE_EXEC_TOOL_NAME, ruleContent: content }] }]
      : [],
  };
}

export function describeRemoteExecTool(port: RemoteExecPort): string {
  const environments = port.environments();
  const list = environments
    .map((environment) =>
      `- ${environment.name} (${environment.host}, folder ${environment.directory})${environment.description ? `: ${environment.description}` : ""}`,
    )
    .join("\n");
  return [
    "Run a shell command on a runner environment: another machine the user registered for builds, tests or jobs that need its hardware or operating system.",
    "The command runs with sh -c in the environment's folder on that machine, with standard input closed; it cannot see this computer's files. Returns exit code, stdout and stderr.",
    `Default timeout ${REMOTE_EXEC_DEFAULT_TIMEOUT_MS / 1000} s, at most ${REMOTE_EXEC_MAX_TIMEOUT_MS / 60_000} min. Use Bash for commands on this computer.`,
    `Environments:\n${list}`,
  ].join(" ");
}

function truncateForModel(output: RemoteExecOutput): { stdout: string; stderr: string } {
  const budget = REMOTE_EXEC_MAX_MODEL_CHARS;
  if (output.stdout.length + output.stderr.length <= budget) return output;
  const errBudget = Math.min(output.stderr.length, Math.floor(budget / 3));
  const outBudget = budget - errBudget;
  const tail = (text: string, size: number) =>
    text.length <= size ? text : `[${text.length - size} earlier characters not shown]\n${text.slice(-size)}`;
  return { stdout: tail(output.stdout, outBudget), stderr: tail(output.stderr, errBudget) };
}

function formatModelContent(output: unknown): ModelMessageContent {
  const value = output as RemoteExecOutput;
  const shown = truncateForModel(value);
  const status = value.timed_out
    ? `Timed out after ${Math.round(value.duration_ms / 1000)} s`
    : `Exit code ${value.exit_code ?? "unknown"}`;
  return [
    `${status} on ${value.environment} (${value.host}).`,
    shown.stdout ? `stdout:\n${shown.stdout}` : "stdout: (empty)",
    shown.stderr ? `stderr:\n${shown.stderr}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function createRemoteExecToolEntry(port: RemoteExecPort): ToolEntry {
  return {
    capability: "Run a command on a runner environment the user registered",
    metadata: {
      name: REMOTE_EXEC_TOOL_NAME,
      description: describeRemoteExecTool(port),
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
      maxOutputBytes: REMOTE_EXEC_MAX_MODEL_CHARS,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: async (input, context) => {
      const parsed = RemoteExecInputSchema.parse(input);
      const environment = port.environments().find((candidate) => candidate.name === parsed.environment);
      if (!environment) throw new Error(`Unknown runner environment: ${parsed.environment}`);
      const result = await port.run({
        environment: parsed.environment,
        command: parsed.command,
        timeoutMs: parsed.timeout_ms ?? REMOTE_EXEC_DEFAULT_TIMEOUT_MS,
        ...(context.abortSignal ? { signal: context.abortSignal } : {}),
      });
      if (context.abortSignal?.aborted) throw new Error("RemoteExec was cancelled.");
      return {
        environment: environment.name,
        host: environment.host,
        exit_code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timed_out: result.timedOut,
        duration_ms: result.durationMs,
      } satisfies RemoteExecOutput;
    },
    validateInput: (input): ToolInputValidationResult => {
      const name = (input as { environment?: unknown } | null)?.environment;
      const known = port.environments().map((environment) => environment.name);
      if (typeof name === "string" && !known.includes(name)) {
        return {
          result: false,
          errorCode: INVALID_INPUT_CODE,
          message: `Unknown runner environment "${name}". Known environments: ${known.join(", ") || "none"}.`,
        };
      }
      return { result: true };
    },
    resolvePermissionRulePolicy: resolveRemoteExecRulePolicy,
    resolveTimeoutBudgetMs: (input) => {
      const requested = (input as { timeout_ms?: unknown } | null)?.timeout_ms;
      const timeout = typeof requested === "number" ? requested : REMOTE_EXEC_DEFAULT_TIMEOUT_MS;
      // Room for the ssh process to be stopped after the command's own timeout.
      return Math.min(timeout, REMOTE_EXEC_MAX_TIMEOUT_MS) + 15_000;
    },
    formatModelContent,
    inputSchema: RemoteExecInputJsonSchema,
    runtimeInputSchema: RemoteExecInputSchema,
    outputSchema: RemoteExecOutputJsonSchema,
    runtimeOutputSchema: RemoteExecOutputSchema,
    permission: REMOTE_EXEC_PERMISSION,
    resultBudget: {
      maxInlineBytes: REMOTE_EXEC_MAX_MODEL_CHARS * 4,
      maxModelBytes: REMOTE_EXEC_MAX_MODEL_CHARS * 4,
      strategy: "truncate",
      preview: { maxBytes: REMOTE_EXEC_MAX_MODEL_CHARS, direction: "tail" },
    },
    timeout: {
      defaultMs: REMOTE_EXEC_DEFAULT_TIMEOUT_MS + 15_000,
      maxMs: REMOTE_EXEC_MAX_TIMEOUT_MS + 15_000,
      allowCallOverride: false,
    },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: "The remote command was cancelled" },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}
