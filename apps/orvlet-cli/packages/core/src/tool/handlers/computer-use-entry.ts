import {
  ComputerUseOutputJsonSchema,
  ComputerUseOutputSchema,
  type ComputerUsePortCommand,
  type PermissionRuleValue,
  type ToolPermissionSpec,
} from "@orvlet/contracts";
import {
  classifyComputerUseAppAccess,
  COMPUTER_USE_PERMISSION_RULE_KEY,
  COMPUTER_USE_TOOL_NAMES,
  computerUseAppRefusal,
  computerUseReadOnlyRefusal,
  isComputerUseReadOnlyTool,
  normalizeComputerUseApp,
} from "@orvlet/shared";
import type {
  ToolApprovalGate,
  ToolEntry,
  ToolExecutionContext,
  ToolHandlerFailure,
  ToolPermissionRulePolicy,
} from "../types.js";
import { formatModelContent } from "./computer-use-format.js";
import type {
  ComputerUseCoordinateSpace,
  ObservedCoordinateBasis,
} from "./computer-use-coordinate-boundary.js";

export interface ComputerUseToolPolicy {
  /** Apps the user allowed in Settings for every project; refreshed from each host response. */
  allowedApps: string[];
  /** Apps the user marked read-only in Settings (row 900); refreshed from each host response. */
  readOnlyApps?: string[];
  /** Apps the user denied in Settings (row 1784): rejected without asking; refreshed from each host response. */
  deniedApps?: string[];
  /** Process-owned coordinate space for pointer actions (`specs/qwen-execution-hardening.md` §13). */
  coordinateSpace?: ComputerUseCoordinateSpace;
  /** Latest observed window/screen dimensions keyed by app name for normalized 0..1000 resolution. */
  observedBasisByApp?: Map<string, ObservedCoordinateBasis>;
}

export const COMPUTER_USE_FAILURE_CODE = 1;
export const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

export type AppInput = { app: string };

export function failure(code: string, message: string): ToolHandlerFailure {
  const hint =
    code === "accessibility_permission_missing" || code === "screen_recording_permission_missing"
      ? " Ask the user to grant the permission in Settings > Computer Use, then try again."
      : code === "stale_element" || code === "no_snapshot"
        ? " Call computer_use_get_app_state again and use the new element indexes."
        : code === "app_terminated"
          ? " Do not reopen the app unless the user still wants it; ask the user how to continue."
          : "";
  return { result: false, errorCode: COMPUTER_USE_FAILURE_CODE, message: `[${code}] ${message}${hint}` };
}

export function supportsImages(context: ToolExecutionContext): boolean {
  return context.model?.properties.inputFormat.supportsImage === true;
}

export async function execute(
  policy: ComputerUseToolPolicy,
  context: ToolExecutionContext,
  command: ComputerUsePortCommand,
): Promise<{ ok: true; result: unknown } | ToolHandlerFailure> {
  const port = context.computerUsePort;
  if (!port) return failure("not_supported", "Computer Use is not available in this session.");
  // Denied apps and the fixed tier of the app's category (row 1784): refuse before the host is asked.
  const appRefusal = computerUseAppRefusal(command, policy.deniedApps);
  if (appRefusal) return failure(appRefusal.code, appRefusal.message);
  // Read-only apps (row 900): refuse before the host is asked, whatever the approval state.
  const readOnlyRefusal = computerUseReadOnlyRefusal(command, policy.readOnlyApps ?? []);
  if (readOnlyRefusal) return failure(readOnlyRefusal.code, readOnlyRefusal.message);
  const response = await port.execute({
    sessionId: context.sessionId,
    ...(context.turnId ? { turnId: context.turnId } : {}),
    toolCallId: context.toolCallId,
    command,
    ...(context.traceContext ? { traceContext: context.traceContext } : {}),
    signal: context.abortSignal,
  });
  if (response.allowedApps) policy.allowedApps = [...response.allowedApps];
  if (response.readOnlyApps) policy.readOnlyApps = [...response.readOnlyApps];
  if (response.deniedApps) policy.deniedApps = [...response.deniedApps];
  if (!response.ok) return failure(response.error.code, response.error.message);
  return { ok: true, result: response.result };
}

// ── Result shapes returned by the helper (validated loosely; they are display data) ──

export const APP_PERMISSION: ToolPermissionSpec = {
  permission: "computer_use",
  reason: "Computer Use reads and controls another app on this Mac",
  riskLevel: "high",
  sideEffectScope: "system",
  needsApproval: true,
  patternSources: ["input"],
  alwaysAllowPatternSources: ["input"],
  denyPriority: "beforeAsk",
  ruleKey: COMPUTER_USE_PERMISSION_RULE_KEY,
};

/** The command method each app-scoped tool sends, for judging the app's tier before anything is asked. */
const TOOL_METHODS: Readonly<Record<string, string>> = {
  [COMPUTER_USE_TOOL_NAMES.openApp]: "openApp",
  [COMPUTER_USE_TOOL_NAMES.getAppState]: "getAppState",
  [COMPUTER_USE_TOOL_NAMES.screenshot]: "screenshot",
  [COMPUTER_USE_TOOL_NAMES.groundTarget]: "getAppState",
  [COMPUTER_USE_TOOL_NAMES.click]: "click",
  [COMPUTER_USE_TOOL_NAMES.typeText]: "typeText",
  [COMPUTER_USE_TOOL_NAMES.pressKey]: "pressKey",
  [COMPUTER_USE_TOOL_NAMES.scroll]: "scroll",
  [COMPUTER_USE_TOOL_NAMES.drag]: "drag",
  [COMPUTER_USE_TOOL_NAMES.wait]: "wait",
  [COMPUTER_USE_TOOL_NAMES.moveToDisplay]: "moveWindowToDisplay",
  [COMPUTER_USE_TOOL_NAMES.setFullScreen]: "setFullScreen",
  [COMPUTER_USE_TOOL_NAMES.highlight]: "highlight",
  [COMPUTER_USE_TOOL_NAMES.listMenuItems]: "listMenuItems",
  [COMPUTER_USE_TOOL_NAMES.selectMenuItem]: "selectMenuItem",
  [COMPUTER_USE_TOOL_NAMES.zoom]: "zoom",
  [COMPUTER_USE_TOOL_NAMES.findElements]: "findElements",
  [COMPUTER_USE_TOOL_NAMES.findText]: "findText",
  [COMPUTER_USE_TOOL_NAMES.hover]: "hover",
  [COMPUTER_USE_TOOL_NAMES.performAction]: "performAction",
  [COMPUTER_USE_TOOL_NAMES.setValue]: "setValue",
  [COMPUTER_USE_TOOL_NAMES.readText]: "readText",
  [COMPUTER_USE_TOOL_NAMES.selectOption]: "selectOption",
};
const BATCH_ACTION_METHODS: Readonly<Record<string, string>> = {
  click: "click",
  type_text: "typeText",
  press_key: "pressKey",
  scroll: "scroll",
  drag: "drag",
  select_menu_item: "selectMenuItem",
  wait: "wait",
};

/**
 * Before anything is asked: a call on a denied app, or one the app's fixed tier does not allow, fails
 * with its reason (row 1784) instead of reaching a prompt.
 */
export function appRefusalForTool(policy: ComputerUseToolPolicy, toolName: string, input: unknown): ToolHandlerFailure | undefined {
  const app = readApp(input);
  if (!app) return undefined;
  let command: { method: string; app: string; actions?: unknown };
  if (toolName === COMPUTER_USE_TOOL_NAMES.batch) {
    const actions = (input as { actions?: unknown } | null)?.actions;
    command = {
      method: "batch",
      app,
      actions: Array.isArray(actions)
        ? actions.map((action) => ({ method: BATCH_ACTION_METHODS[String((action as { action?: unknown } | null)?.action)] ?? "unknown" }))
        : [{ method: "unknown" }],
    };
  } else {
    const method = TOOL_METHODS[toolName];
    if (!method) return undefined;
    command = { method, app };
  }
  const refusal = computerUseAppRefusal(command, policy.deniedApps);
  return refusal ? failure(refusal.code, refusal.message) : undefined;
}

export function readApp(input: unknown): string {
  const app = (input as Partial<AppInput> | null)?.app;
  return typeof app === "string" ? app : "";
}

/** Rules under the shared key match when their content names the same app (or no app). */
export function resolveComputerUseRulePolicy(input: unknown): ToolPermissionRulePolicy {
  const app = normalizeComputerUseApp(readApp(input));
  return {
    evaluateRules: (_behavior, rules: readonly PermissionRuleValue[]) =>
      rules.some((rule) => !rule.ruleContent || normalizeComputerUseApp(rule.ruleContent) === app),
    suggestedPermissionUpdates: app
      ? [
          {
            type: "addRules",
            behavior: "allow",
            rules: [{ toolName: COMPUTER_USE_PERMISSION_RULE_KEY, ruleContent: app }],
          },
        ]
      : [],
  };
}

export function appApproval(
  policy: ComputerUseToolPolicy,
  readOnlyTool = false,
): (input: unknown) => ToolApprovalGate {
  return (input) => {
    const access = classifyComputerUseAppAccess(readApp(input), policy.allowedApps, policy.readOnlyApps ?? []);
    // A read-only app's reads proceed; its writes ask here and are refused in `execute` (row 900).
    return access === "always" || (access === "read-only" && readOnlyTool) ? { gate: "proceed" } : { gate: "ask" };
  };
}

export const COMMON = {
  timeout: { defaultMs: 60_000, maxMs: 120_000, allowCallOverride: false },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
  resultBudget: {
    maxInlineBytes: MAX_OUTPUT_BYTES,
    maxModelBytes: MAX_OUTPUT_BYTES,
    strategy: "truncate",
    preview: { maxBytes: MAX_OUTPUT_BYTES, direction: "head" },
  },
  outputSchema: ComputerUseOutputJsonSchema,
  runtimeOutputSchema: ComputerUseOutputSchema,
  formatModelContent,
} as const satisfies Partial<ToolEntry>;

export function appTool(
  policy: ComputerUseToolPolicy,
  spec: {
    name: string;
    description: string;
    capability: string;
    inputSchema: ToolEntry["inputSchema"];
    runtimeInputSchema: unknown;
    handler: ToolEntry["handler"];
    cancelMessage: string;
    readOnly?: boolean;
    resolvePermissionCapability?: ToolEntry["resolvePermissionCapability"];
    resolveTimeoutBudgetMs?: NonNullable<ToolEntry["resolveTimeoutBudgetMs"]>;
    timeout?: ToolEntry["timeout"];
    prepareApproval?: (input: unknown) => ToolApprovalGate;
  },
): ToolEntry {
  return {
    ...COMMON,
    capability: spec.capability,
    metadata: {
      name: spec.name,
      description: spec.description,
      // Reading another app's window is still subject to per-app approval, so no tool here is
      // read-only for the permission modes (plan mode must not bypass the app approval).
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      timeoutMs: 60_000,
      maxOutputBytes: MAX_OUTPUT_BYTES,
      sideEffectScope: "system",
      riskLevel: "high",
      needsApproval: true,
    },
    handler: spec.handler,
    inputSchema: spec.inputSchema,
    runtimeInputSchema: spec.runtimeInputSchema,
    ...(spec.resolveTimeoutBudgetMs ? { resolveTimeoutBudgetMs: spec.resolveTimeoutBudgetMs } : {}),
    timeout: spec.timeout ?? COMMON.timeout,
    permission: APP_PERMISSION,
    resolvePermissionRulePolicy: resolveComputerUseRulePolicy,
    ...(spec.resolvePermissionCapability ? { resolvePermissionCapability: spec.resolvePermissionCapability } : {}),
    prepareApproval: spec.prepareApproval ?? appApproval(policy, isComputerUseReadOnlyTool(spec.name)),
    validateInput: (input) => appRefusalForTool(policy, spec.name, input) ?? { result: true },
    cancellation: { supported: true, cleanup: "bestEffort", userVisibleMessage: spec.cancelMessage },
  };
}

export const WORKFLOW_GUIDANCE =
  "Workflow: computer_use_list_apps (or computer_use_open_app) → computer_use_get_app_state (or computer_use_find_elements to locate a control by text or role) → act with element_index where possible → computer_use_get_app_state again to confirm. When a control's text is not in the tree, computer_use_find_text reads on-screen text with clickable frames. Coordinates are window coordinates from the latest state or screenshot of that app.";
