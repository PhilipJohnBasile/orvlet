// ============================================================
// Debug tool: Debug Adapter Protocol sessions (specs/debugging.md)
// ============================================================

import {
  DEBUG_READ_ACTIONS,
  DEBUG_TIMEOUT_DEFAULT_SECONDS,
  DEBUG_TIMEOUT_MAX_SECONDS,
  DEBUG_TOOL_NAME,
  DebugInputJsonSchema,
  DebugInputSchema,
  DebugToolOutputJsonSchema,
  DebugToolOutputSchema,
  type DebugAction,
  type DebugInput,
  type DebugToolPort,
  type PermissionRuleValue,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import type {
  ToolEntry,
  ToolInputValidationResult,
  ToolPermissionRulePolicy,
  ToolRuntimePermissionCapability,
} from "../types.js";
import { runDebugAction, timeoutSecondsOf } from "./debug-actions.js";
import { DEBUG_MAX_TEXT_BYTES } from "./debug-format.js";

const INVALID_INPUT_CODE = 1;
const CLEANUP_GRACE_MS = 10_000;

/** Actions that change only the debugger's own state and run no program code. */
const DEBUGGER_STATE_ACTIONS: ReadonlySet<DebugAction> = new Set<DebugAction>([
  "set_breakpoint",
  "remove_breakpoint",
  "pause",
  "terminate",
]);

const DESCRIPTION = [
  "Debug a program with a real debugger (Debug Adapter Protocol): stop at breakpoints and read the stack and variables instead of adding print statements.",
  "Typical flow: set_breakpoint (file+line) → launch (program, args) → the result shows where it stopped, the stack and local variables → step_over/step_in/step_out/continue → evaluate expressions → terminate.",
  "launch also accepts file+line (or function) to set that breakpoint first. With breakpoints the program runs to the first one; without, it stops at the first line.",
  "continue and steps return \"still running\" when the program does not stop within `timeout` seconds; then use pause or output.",
  "scopes/variables take references from earlier results. One debug session at a time; terminate it when done.",
].join(" ");

const EXEC_PERMISSION: ToolPermissionSpec = {
  permission: "debug",
  // Diagnostic only; the desktop shows its own plain-English prompt for this tool.
  reason: "Debugging runs the program and can execute code inside it",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["toolName"],
  alwaysAllowPatternSources: ["toolName"],
  denyPriority: "beforeAsk",
};

export function createDebugToolEntry(port: DebugToolPort): ToolEntry {
  return {
    capability: "Run a program under a debugger and inspect its stack and variables",
    metadata: {
      name: DEBUG_TOOL_NAME,
      description: DESCRIPTION,
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: DEBUG_TIMEOUT_DEFAULT_SECONDS * 1000,
      maxOutputBytes: DEBUG_MAX_TEXT_BYTES,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: async (input, context) => runDebugAction(DebugInputSchema.parse(input), port, context),
    validateInput: validateDebugInput,
    resolvePermissionCapability: resolveDebugPermissionCapability,
    resolvePermissionRulePolicy: resolveDebugRulePolicy,
    resolveTimeoutBudgetMs: (input) => timeoutSecondsOf(input) * 1000,
    formatModelContent: (output) => (output as { text: string }).text,
    inputSchema: DebugInputJsonSchema,
    outputSchema: DebugToolOutputJsonSchema,
    runtimeInputSchema: DebugInputSchema,
    runtimeOutputSchema: DebugToolOutputSchema,
    permission: EXEC_PERMISSION,
    resultBudget: {
      maxInlineBytes: DEBUG_MAX_TEXT_BYTES,
      maxModelBytes: DEBUG_MAX_TEXT_BYTES,
      strategy: "truncate",
      preview: { maxBytes: DEBUG_MAX_TEXT_BYTES, direction: "head" },
    },
    timeout: {
      defaultMs: DEBUG_TIMEOUT_DEFAULT_SECONDS * 1000,
      maxMs: DEBUG_TIMEOUT_MAX_SECONDS * 1000,
      allowCallOverride: false,
      cleanupGraceMs: CLEANUP_GRACE_MS,
    },
    cancellation: {
      supported: true,
      cleanup: "bestEffort",
      userVisibleMessage: "The debugger action was cancelled",
    },
    trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  };
}

/** Read actions and debugger-state actions do not ask; running code does (specs/debugging.md). */
export function resolveDebugPermissionCapability(input: unknown): ToolRuntimePermissionCapability | undefined {
  const action = isRecord(input) ? (input.action as DebugAction | undefined) : undefined;
  if (action !== undefined && DEBUG_READ_ACTIONS.has(action)) {
    return {
      readOnly: true,
      destructive: false,
      needsApproval: false,
      riskLevel: "low",
      sideEffectScope: "none",
      permission: { permission: "read", needsApproval: false, riskLevel: "low", sideEffectScope: "none" },
    };
  }
  const conditional = isRecord(input) && (input.condition !== undefined || input.hit_condition !== undefined);
  if (action !== undefined && DEBUGGER_STATE_ACTIONS.has(action) && !(action === "set_breakpoint" && conditional)) {
    return {
      readOnly: false,
      destructive: false,
      needsApproval: false,
      riskLevel: "low",
      sideEffectScope: "none",
      permission: { needsApproval: false, riskLevel: "low", sideEffectScope: "none" },
    };
  }
  return undefined;
}

/** An "always allow" rule for Debug covers every debugging action of the project, whatever its input. */
export function resolveDebugRulePolicy(): ToolPermissionRulePolicy {
  return {
    evaluateRules: (_behavior, rules: readonly PermissionRuleValue[]) => rules.some((rule) => !rule.ruleContent),
    suggestedPermissionUpdates: [
      { type: "addRules", behavior: "allow", rules: [{ toolName: DEBUG_TOOL_NAME }] },
    ],
  } as ToolPermissionRulePolicy;
}

const REQUIRED: Partial<Record<DebugAction, (input: DebugInput) => string | undefined>> = {
  launch: (input) => (input.program ? undefined : "launch needs program."),
  attach: (input) =>
    input.pid !== undefined || (input.host !== undefined && input.port !== undefined)
      ? undefined
      : "attach needs pid, or host and port.",
  set_breakpoint: breakpointTarget,
  remove_breakpoint: breakpointTarget,
  variables: (input) => (input.variables_reference ? undefined : "variables needs variables_reference (from scopes or variables)."),
  evaluate: (input) => (input.expression ? undefined : "evaluate needs expression."),
};

function breakpointTarget(input: DebugInput): string | undefined {
  if (input.function !== undefined) return input.file === undefined ? undefined : "Give file+line or function, not both.";
  return input.file !== undefined && input.line !== undefined ? undefined : `${input.action} needs file and line, or function.`;
}

export function validateDebugInput(input: unknown): ToolInputValidationResult {
  const parsed = DebugInputSchema.safeParse(input);
  if (!parsed.success) return { result: true };
  const message = REQUIRED[parsed.data.action]?.(parsed.data);
  return message ? { result: false, errorCode: INVALID_INPUT_CODE, message } : { result: true };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
