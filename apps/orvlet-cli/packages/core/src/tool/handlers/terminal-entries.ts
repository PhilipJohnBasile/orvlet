import {
  TERMINAL_CLOSE_TOOL_NAME,
  TERMINAL_LIST_TOOL_NAME,
  TERMINAL_READ_TOOL_NAME,
  TERMINAL_START_TOOL_NAME,
  TERMINAL_WRITE_TOOL_NAME,
  TerminalCloseInputJsonSchema,
  TerminalCloseInputSchema,
  TerminalListInputJsonSchema,
  TerminalListInputSchema,
  TerminalListOutputJsonSchema,
  TerminalListOutputSchema,
  TerminalReadInputJsonSchema,
  TerminalReadInputSchema,
  TerminalStartInputJsonSchema,
  TerminalStartInputSchema,
  TerminalToolOutputJsonSchema,
  TerminalToolOutputSchema,
  TerminalWriteInputJsonSchema,
  TerminalWriteInputSchema,
  terminalProgramFromId,
  type PermissionRuleValue,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import type {
  ToolEntry,
  ToolInputValidationResult,
  ToolPermissionRulePolicy,
  ToolRuntimePermissionCapability,
} from "../types.js";
import { resolveBashPermissionRulePolicy } from "./bash-command-permission-policy.js";
import { resolveBashSandboxPermission, resolveCommandPrivacyEgress } from "./bash-command-sandbox.js";
import {
  TERMINAL_TOOL_TIMEOUT_MS,
  INVALID_PATTERN_CODE,
  MISSING_INPUT_CODE,
  MAX_MODEL_BYTES,
  START_DESCRIPTION,
  WRITE_DESCRIPTION,
  READ_DESCRIPTION,
  CLOSE_DESCRIPTION,
  LIST_DESCRIPTION,
} from "./terminal-policy.js";
import {
  startHandler,
  writeHandler,
  readHandler,
  closeHandler,
  listHandler,
  formatTerminalListContent,
  formatTerminalModelContent,
} from "./terminal-operations.js";

const START_PERMISSION: ToolPermissionSpec = {
  permission: "bash",
  reason: "An interactive terminal runs a shell command that may affect the workspace, git, network or system state",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["command"],
  alwaysAllowPatternSources: ["command"],
  denyPriority: "beforeAsk",
  // Bash rules (deny, ask, allow) apply to the command a terminal starts.
  ruleKey: "Bash",
};

const WRITE_PERMISSION: ToolPermissionSpec = {
  permission: "bash",
  reason: "Typing into a terminal sends input to a running program",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
};

function startPermissionCapability(
  input: unknown,
  context?: Parameters<NonNullable<ToolEntry["resolvePermissionCapability"]>>[1],
): ToolRuntimePermissionCapability | undefined {
  const sandbox = resolveBashSandboxPermission(input, context?.commandSandbox);
  if (sandbox === "escape") return { commandSandboxEscape: true };
  if (sandbox === "auto-approve") return { commandSandboxAutoApprove: true };
  return undefined;
}

/** Rules for writes match the terminal's program (from its id); `*` or no content matches all. */
export function resolveTerminalWriteRulePolicy(input: unknown): ToolPermissionRulePolicy {
  const terminalId =
    typeof input === "object" && input !== null && typeof (input as { terminal_id?: unknown }).terminal_id === "string"
      ? (input as { terminal_id: string }).terminal_id
      : "";
  const program = terminalProgramFromId(terminalId);
  return {
    evaluateRules: (_behavior, rules: readonly PermissionRuleValue[]) =>
      rules.some(
        (rule) =>
          !rule.ruleContent ||
          rule.ruleContent.trim() === "*" ||
          (program !== undefined && rule.ruleContent.trim() === program),
      ),
    suggestedPermissionUpdates: program
      ? [
          {
            type: "addRules",
            behavior: "allow",
            rules: [{ toolName: TERMINAL_WRITE_TOOL_NAME, ruleContent: program }],
          },
        ]
      : [],
  };
}

function validatePattern(input: unknown): ToolInputValidationResult {
  const pattern =
    typeof input === "object" && input !== null ? (input as { wait_for?: unknown }).wait_for : undefined;
  if (typeof pattern !== "string") return { result: true };
  try {
    new RegExp(pattern, "u");
    return { result: true };
  } catch (error) {
    return {
      result: false,
      errorCode: INVALID_PATTERN_CODE,
      message: `wait_for is not a valid regular expression: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function validateWrite(input: unknown): ToolInputValidationResult {
  const record = typeof input === "object" && input !== null ? (input as Record<string, unknown>) : {};
  if (record.key === undefined && typeof record.input !== "string") {
    return { result: false, errorCode: MISSING_INPUT_CODE, message: "Give input (text to type) or key." };
  }
  if (record.key !== undefined && typeof record.input === "string" && record.input.length > 0) {
    return { result: false, errorCode: MISSING_INPUT_CODE, message: "Give either input or key, not both." };
  }
  return validatePattern(input);
}

// ── Entries ──

const COMMON = {
  outputSchema: TerminalToolOutputJsonSchema,
  runtimeOutputSchema: TerminalToolOutputSchema,
  formatModelContent: formatTerminalModelContent,
  resultBudget: {
    maxInlineBytes: MAX_MODEL_BYTES,
    maxModelBytes: MAX_MODEL_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MAX_MODEL_BYTES, direction: "tail" },
  },
  timeout: { defaultMs: TERMINAL_TOOL_TIMEOUT_MS, maxMs: TERMINAL_TOOL_TIMEOUT_MS, allowCallOverride: false },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Waiting for terminal output was cancelled",
  },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
} as const satisfies Partial<ToolEntry>;

export const terminalStartEntry: ToolEntry = {
  ...COMMON,
  capability: "Start an interactive program in a pseudo-terminal",
  metadata: {
    name: TERMINAL_START_TOOL_NAME,
    description: START_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: TERMINAL_TOOL_TIMEOUT_MS,
    maxOutputBytes: MAX_MODEL_BYTES,
    sideEffectScope: "system",
    riskLevel: "high",
    needsApproval: true,
  },
  handler: startHandler,
  validateInput: validatePattern,
  inputSchema: TerminalStartInputJsonSchema,
  runtimeInputSchema: TerminalStartInputSchema,
  permission: START_PERMISSION,
  resolvePermissionCapability: startPermissionCapability,
  resolvePermissionRulePolicy: resolveBashPermissionRulePolicy,
  resolvePrivacyEgress: resolveCommandPrivacyEgress,
};

export const terminalWriteEntry: ToolEntry = {
  ...COMMON,
  capability: "Type into an interactive terminal session",
  metadata: {
    name: TERMINAL_WRITE_TOOL_NAME,
    description: WRITE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: TERMINAL_TOOL_TIMEOUT_MS,
    maxOutputBytes: MAX_MODEL_BYTES,
    sideEffectScope: "system",
    riskLevel: "high",
    needsApproval: true,
  },
  handler: writeHandler,
  validateInput: validateWrite,
  inputSchema: TerminalWriteInputJsonSchema,
  runtimeInputSchema: TerminalWriteInputSchema,
  permission: WRITE_PERMISSION,
  resolvePermissionRulePolicy: resolveTerminalWriteRulePolicy,
  // Typing into a running session: judged by the current sandbox setting like a new command.
  resolvePrivacyEgress: resolveCommandPrivacyEgress,
};

const READ_ONLY_PERMISSION: ToolPermissionSpec = {
  permission: "read",
  reason: "Reading terminal output does not change anything",
  riskLevel: "low",
  sideEffectScope: "none",
  needsApproval: false,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
};

export const terminalReadEntry: ToolEntry = {
  ...COMMON,
  capability: "Read output from an interactive terminal session",
  metadata: {
    name: TERMINAL_READ_TOOL_NAME,
    description: READ_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: TERMINAL_TOOL_TIMEOUT_MS,
    maxOutputBytes: MAX_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: readHandler,
  validateInput: validatePattern,
  inputSchema: TerminalReadInputJsonSchema,
  runtimeInputSchema: TerminalReadInputSchema,
  permission: READ_ONLY_PERMISSION,
};

export const terminalCloseEntry: ToolEntry = {
  ...COMMON,
  capability: "End an interactive terminal session",
  metadata: {
    name: TERMINAL_CLOSE_TOOL_NAME,
    description: CLOSE_DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: TERMINAL_TOOL_TIMEOUT_MS,
    maxOutputBytes: MAX_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: closeHandler,
  inputSchema: TerminalCloseInputJsonSchema,
  runtimeInputSchema: TerminalCloseInputSchema,
  permission: {
    ...READ_ONLY_PERMISSION,
    permission: "bash",
    reason: "Closing a terminal only ends a program the agent started",
  },
};

export const terminalListEntry: ToolEntry = {
  ...COMMON,
  capability: "List the terminal sessions this session started",
  outputSchema: TerminalListOutputJsonSchema,
  runtimeOutputSchema: TerminalListOutputSchema,
  formatModelContent: formatTerminalListContent,
  metadata: {
    name: TERMINAL_LIST_TOOL_NAME,
    description: LIST_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: TERMINAL_TOOL_TIMEOUT_MS,
    maxOutputBytes: MAX_MODEL_BYTES,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  handler: listHandler,
  inputSchema: TerminalListInputJsonSchema,
  runtimeInputSchema: TerminalListInputSchema,
  permission: {
    ...READ_ONLY_PERMISSION,
    reason: "Listing the agent's own terminals shows no output and changes nothing",
    patternSources: [],
    alwaysAllowPatternSources: [],
  },
};
