import {
  ComputerUseBatchInputJsonSchema,
  ComputerUseBatchInputSchema,
  ComputerUseClipboardReadInputJsonSchema,
  ComputerUseClipboardReadInputSchema,
  ComputerUseClipboardWriteInputJsonSchema,
  ComputerUseClipboardWriteInputSchema,
  type ComputerUseBatchActionInput,
  type ComputerUseOutput,
  type PermissionRuleValue,
} from "@orvlet/contracts";
import {
  classifyComputerUseBatchInput,
  COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY,
  COMPUTER_USE_BATCH_MAX_TIMEOUT_MS,
  COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS,
  COMPUTER_USE_TOOL_NAMES,
  estimateComputerUseBatchTimeoutMs,
} from "@orvlet/shared";
import type { ToolEntry, ToolRuntimePermissionCapability } from "../types.js";
import {
  type ComputerUseToolPolicy,
  COMPUTER_USE_FAILURE_CODE,
  MAX_OUTPUT_BYTES,
  type AppInput,
  failure,
  execute,
  APP_PERMISSION,
  appApproval,
  COMMON,
  appTool,
} from "./computer-use-entry.js";
import {
  formatClipboardRead,
  toBatchPortAction,
  formatBatchResult,
} from "./computer-use-format.js";

export function createComputerUseBatchClipboardEntries(policy: ComputerUseToolPolicy) {
  const batch = appTool(policy, {
    name: COMPUTER_USE_TOOL_NAMES.batch,
    description:
      "Run 1 to 20 actions on one app in a single call, in order, stopping at the first one that fails: click, type_text, press_key, scroll, drag, select_menu_item and wait. Use it for a known sequence (click a field, type, press return); read the app state again afterwards.",
    capability: "Run a sequence of actions in a Mac app",
    inputSchema: ComputerUseBatchInputJsonSchema,
    runtimeInputSchema: ComputerUseBatchInputSchema,
    cancelMessage: "The batch was cancelled",
    timeout: {
      defaultMs: 60_000,
      maxMs: COMPUTER_USE_BATCH_MAX_TIMEOUT_MS + COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS,
      allowCallOverride: false,
    },
    resolveTimeoutBudgetMs: (input) => {
      const actions = (input as { actions: ComputerUseBatchActionInput[] }).actions;
      const estimate = estimateComputerUseBatchTimeoutMs(actions.map(toBatchPortAction));
      return Math.min(
        COMPUTER_USE_BATCH_MAX_TIMEOUT_MS + COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS,
        estimate + COMPUTER_USE_BATCH_TOOL_TIMEOUT_GRACE_MS,
      );
    },
    // The batch asks every time when any action would (specs/computer-use.md, "Batches").
    resolvePermissionCapability: (input): ToolRuntimePermissionCapability | undefined => {
      if (classifyComputerUseBatchInput(input) === "normal") return undefined;
      return { permission: { ...APP_PERMISSION, riskLevel: "critical", alwaysAsk: true } };
    },
    prepareApproval: (input) => {
      if (classifyComputerUseBatchInput(input) !== "normal") return { gate: "ask" };
      return appApproval(policy)(input);
    },
    handler: async (input, context) => {
      const { app, actions } = input as AppInput & { actions: ComputerUseBatchActionInput[] };
      if (classifyComputerUseBatchInput(input) === "stop-shortcut") {
        return failure("invalid_request", "A batch may not press the shortcut reserved for the user to stop Computer Use.");
      }
      const response = await execute(policy, context, {
        method: "batch",
        app,
        actions: actions.map(toBatchPortAction),
      });
      if ("errorCode" in response) return response;
      const text = formatBatchResult(response.result, actions, app);
      const failed = (response.result as { error?: unknown } | undefined)?.error;
      if (failed) return { result: false, errorCode: COMPUTER_USE_FAILURE_CODE, message: text };
      return { text, app, result: response.result } satisfies ComputerUseOutput;
    },
  });

  const clipboardRead: ToolEntry = {
    ...COMMON,
    capability: "Read the text on the clipboard",
    metadata: {
      name: COMPUTER_USE_TOOL_NAMES.clipboardRead,
      description:
        "Read the plain text on this Mac's clipboard. The user is asked every time. Content a password manager marked as concealed is never returned.",
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: 15_000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      sideEffectScope: "system",
      riskLevel: "critical",
      needsApproval: true,
    },
    handler: async (input, context) => {
      const { max_chars } = input as { max_chars?: number };
      const response = await execute(policy, context, {
        method: "readClipboard",
        ...(max_chars ? { maxChars: max_chars } : {}),
      });
      if ("errorCode" in response) return response;
      return { text: formatClipboardRead(response.result) } satisfies ComputerUseOutput;
    },
    inputSchema: ComputerUseClipboardReadInputJsonSchema,
    runtimeInputSchema: ComputerUseClipboardReadInputSchema,
    // The clipboard can hold anything the user copied anywhere: ask every time, in every mode.
    permission: {
      permission: "computer_use",
      reason: "Reads whatever the user last copied, from any app",
      riskLevel: "critical",
      sideEffectScope: "system",
      needsApproval: true,
      alwaysAsk: true,
      askOptions: { allowAlways: false },
      patternSources: ["toolName"],
      denyPriority: "beforeAsk",
    },
    prepareApproval: () => ({ gate: "ask" }),
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Reading the clipboard was cancelled" },
  };

  const clipboardWrite: ToolEntry = {
    ...COMMON,
    capability: "Put text on the clipboard",
    metadata: {
      name: COMPUTER_USE_TOOL_NAMES.clipboardWrite,
      description:
        "Replace the clipboard's contents with plain text, for example to paste it into an app with cmd+v. Pasting into a terminal always asks the user.",
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: 15_000,
      maxOutputBytes: 4_096,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: async (input, context) => {
      const { text } = input as { text: string };
      const response = await execute(policy, context, { method: "writeClipboard", text });
      if ("errorCode" in response) return response;
      return { text: `Put ${text.length} characters on the clipboard.`, result: response.result } satisfies ComputerUseOutput;
    },
    inputSchema: ComputerUseClipboardWriteInputJsonSchema,
    runtimeInputSchema: ComputerUseClipboardWriteInputSchema,
    permission: {
      permission: "computer_use",
      reason: "Replaces what the user copied",
      riskLevel: "high",
      sideEffectScope: "system",
      needsApproval: true,
      patternSources: ["toolName"],
      alwaysAllowPatternSources: ["toolName"],
      denyPriority: "beforeAsk",
      ruleKey: COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY,
    },
    resolvePermissionRulePolicy: () => ({
      evaluateRules: (_behavior, rules: readonly PermissionRuleValue[]) => rules.some((rule) => !rule.ruleContent),
      suggestedPermissionUpdates: [
        {
          type: "addRules",
          behavior: "allow",
          rules: [{ toolName: COMPUTER_USE_CLIPBOARD_PERMISSION_RULE_KEY }],
        },
      ],
    }),
    cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Writing the clipboard was cancelled" },
  };
  return { batch, clipboardRead, clipboardWrite };
}
