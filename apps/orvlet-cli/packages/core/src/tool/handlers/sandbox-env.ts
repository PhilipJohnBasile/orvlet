// ============================================================
// SandboxEnv (specs/portable-sandbox-environments.md, "Agent tasks")
// ============================================================
//
// Runs a command in a portable sandbox environment the user approved for this task. The port
// creates the task's approved environment on first use, reuses it, or rehydrates it after loss,
// then runs the command with the lease that step returned. The handler validates input and formats
// the result. It asks like Bash, with its own rule key, so a Bash rule never allows an environment
// command and a rule for one environment never allows another (the RemoteExec rule matching).

import {
  SANDBOX_ENV_MAX_MODEL_CHARS,
  SANDBOX_ENV_MAX_TIMEOUT_MS,
  SANDBOX_ENV_TOOL_NAME,
  SandboxEnvInputJsonSchema,
  SandboxEnvInputSchema,
  SandboxEnvOutputJsonSchema,
  SandboxEnvOutputSchema,
  type ModelMessageContent,
  type PermissionRuleValue,
  type SandboxEnvOutput,
  type SandboxEnvPort,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import type { ToolEntry, ToolInputValidationResult, ToolPermissionRulePolicy } from "../types.js";
import { remoteExecRuleContent, remoteExecRuleMatches } from "./remote-exec-rules.js";

const INVALID_INPUT_CODE = 1;
/** Room for containment after the manifest's own time limit. */
const CONTAINMENT_GRACE_MS = 60_000;

export const SANDBOX_ENV_PERMISSION: ToolPermissionSpec = {
  permission: "sandbox_env",
  reason: "Runs a shell command in a sandbox environment the user approved for this task",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
  ruleKey: SANDBOX_ENV_TOOL_NAME,
};

export function resolveSandboxEnvRulePolicy(input: unknown): ToolPermissionRulePolicy {
  const content = remoteExecRuleContent(input);
  return {
    evaluateRules: (behavior, rules: readonly PermissionRuleValue[]) =>
      rules.some((rule) => remoteExecRuleMatches(rule.ruleContent, input, behavior)),
    suggestedPermissionUpdates: content
      ? [{ type: "addRules", behavior: "allow", rules: [{ toolName: SANDBOX_ENV_TOOL_NAME, ruleContent: content }] }]
      : [],
  };
}

export function describeSandboxEnvTool(port: SandboxEnvPort): string {
  const list = port
    .environments()
    .map((environment) => `- ${environment.name} (network ${environment.network}, time limit ${environment.timeoutSeconds} s)`)
    .join("\n");
  return [
    "Run a shell command in a sandbox environment the user approved for this task: a confined folder on this computer with the mounts, inputs, network and limits of its approved manifest.",
    "The command runs with /bin/sh -c in the environment's work folder. The first call creates the environment; when it was lost or destroyed, the next call restores it from its latest approved snapshot. Commands whose outcome is unknown are never re-run.",
    "Only environments of this task can be used. Use Bash for ordinary commands in the workspace.",
    `Environments:\n${list}`,
  ].join(" ");
}

function tail(text: string, size: number): string {
  return text.length <= size ? text : `[${text.length - size} earlier characters not shown]\n${text.slice(-size)}`;
}

function formatModelContent(output: unknown): ModelMessageContent {
  const value = output as SandboxEnvOutput;
  const budget = SANDBOX_ENV_MAX_MODEL_CHARS;
  const errBudget = Math.min(value.stderr.length, Math.floor(budget / 3));
  const status = value.timed_out ? "Timed out" : `Exit code ${value.exit_code}`;
  return [
    `${status} in ${value.environment} (instance ${value.instance}, lease epoch ${value.lease_epoch}, effect ${value.effect_id}).`,
    value.uncertain_effects.length > 0
      ? `Restored from the approved snapshot. Effects with an unknown outcome were not re-run: ${value.uncertain_effects.join(", ")}.`
      : "",
    value.stopped_processes > 0 ? `Stopped ${value.stopped_processes} process(es) the command left running.` : "",
    value.lingering.length > 0
      ? `Processes still running or using the environment: ${value.lingering.join(", ")}. The outcome is uncertain until the user reconciles it.`
      : "",
    value.stdout ? `stdout:\n${tail(value.stdout, budget - errBudget)}` : "stdout: (empty)",
    value.stderr ? `stderr:\n${tail(value.stderr, errBudget)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

export function createSandboxEnvToolEntry(port: SandboxEnvPort): ToolEntry {
  const timeoutFor = (name: unknown) => {
    const environment = port.environments().find((candidate) => candidate.name === name);
    return Math.min((environment?.timeoutSeconds ?? 600) * 1000, SANDBOX_ENV_MAX_TIMEOUT_MS) + CONTAINMENT_GRACE_MS;
  };
  return {
    capability: "Run a command in a sandbox environment the user approved for this task",
    metadata: {
      name: SANDBOX_ENV_TOOL_NAME,
      description: describeSandboxEnvTool(port),
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: SANDBOX_ENV_MAX_TIMEOUT_MS + CONTAINMENT_GRACE_MS,
      maxOutputBytes: SANDBOX_ENV_MAX_MODEL_CHARS,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: async (input, context) => {
      const parsed = SandboxEnvInputSchema.parse(input);
      if (!port.environments().some((candidate) => candidate.name === parsed.environment)) {
        throw new Error(`Unknown sandbox environment: ${parsed.environment}`);
      }
      const result = await port.run({
        environment: parsed.environment,
        command: parsed.command,
        sessionId: context.sessionId,
        ...(context.abortSignal ? { signal: context.abortSignal } : {}),
      });
      if (context.abortSignal?.aborted) throw new Error("SandboxEnv was cancelled.");
      return {
        environment: parsed.environment,
        instance: result.instance,
        lease_epoch: result.leaseEpoch,
        effect_id: result.effectId,
        exit_code: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
        timed_out: result.timedOut,
        stopped_processes: result.stoppedProcesses,
        lingering: [...result.lingering],
        uncertain_effects: [...result.uncertainEffects],
      } satisfies SandboxEnvOutput;
    },
    validateInput: (input): ToolInputValidationResult => {
      const name = (input as { environment?: unknown } | null)?.environment;
      const known = port.environments().map((environment) => environment.name);
      if (typeof name === "string" && !known.includes(name)) {
        return {
          result: false,
          errorCode: INVALID_INPUT_CODE,
          message: `Unknown sandbox environment "${name}". Known environments: ${known.join(", ") || "none"}.`,
        };
      }
      return { result: true };
    },
    resolvePermissionRulePolicy: resolveSandboxEnvRulePolicy,
    resolveTimeoutBudgetMs: (input) => timeoutFor((input as { environment?: unknown } | null)?.environment),
    formatModelContent,
    inputSchema: SandboxEnvInputJsonSchema,
    runtimeInputSchema: SandboxEnvInputSchema,
    outputSchema: SandboxEnvOutputJsonSchema,
    runtimeOutputSchema: SandboxEnvOutputSchema,
    permission: SANDBOX_ENV_PERMISSION,
    resultBudget: {
      maxInlineBytes: SANDBOX_ENV_MAX_MODEL_CHARS * 4,
      maxModelBytes: SANDBOX_ENV_MAX_MODEL_CHARS * 4,
      strategy: "truncate",
      preview: { maxBytes: SANDBOX_ENV_MAX_MODEL_CHARS, direction: "tail" },
    },
    timeout: {
      defaultMs: SANDBOX_ENV_MAX_TIMEOUT_MS + CONTAINMENT_GRACE_MS,
      maxMs: SANDBOX_ENV_MAX_TIMEOUT_MS + CONTAINMENT_GRACE_MS,
      allowCallOverride: false,
    },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: "The sandbox environment command was cancelled" },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}
