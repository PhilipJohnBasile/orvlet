import type {
  ExecutionPort,
  HookEventName,
  HookExecutionDescriptor,
  HookInput,
  HookJSONOutput,
  HookPermissionDecision,
  HookSourceKind,
  HooksRuntimeConfig,
  WorkspaceHookBundleSnapshot,
  Logger,
  PermissionRequestHookDecision,
  SessionEvent,
} from "@orvlet/contracts";

import type { WorkspaceHookRuntimeAdmissionPort } from "./workspace-hook-runtime-admission.js";

export interface HookCallbackContext {
  hookIndex: number;
  signal?: AbortSignal;
  /** The originating tool call's admitted request set; never included in HookInput JSON. */
  offeredToolNames?: ReadonlySet<string>;
}

/**
 * Hook configuration. The executor can attach stderr diagnostics; this information only enters lifecycle events,
 * is not involved in Hook decisions, and Hook JSON is not exposed to the model.
 */
export interface HookCallbackDiagnostics {
  errorMessage?: string;
  stderrPreview?: string;
  stdoutPreview?: string;
}

export interface HookCallbackResult {
  kind: "hookCallbackResult";
  diagnostics?: HookCallbackDiagnostics;
  output?: HookJSONOutput;
}

export type HookCallback = (
  input: HookInput,
  context: HookCallbackContext,
) =>
  | HookJSONOutput
  | HookCallbackResult
  | void
  | Promise<HookJSONOutput | HookCallbackResult | void>;

export interface HookRunAdmissionDecision {
  allowed: boolean;
  reasonCode?: string;
  skipLifecycle?: boolean;
}

export interface HookRegistration {
  admission?: (input: HookInput) => HookRunAdmissionDecision;
  verifyBeforeDispatch?: (
    input: HookInput,
    signal: AbortSignal,
  ) => Promise<HookRunAdmissionDecision>;
  async?: boolean;
  /**
   * `block`: a failure of this hook (start failure, timeout, bad exit, invalid output) blocks the
   * action like exit code 2 (specs/hooks.md, "Fail-closed hooks"). Absent means `allow`.
   */
  onFailure?: import("@orvlet/contracts").HookFailurePolicy;
  callback: HookCallback;
  descriptor?: HookExecutionDescriptor | ((input: HookInput) => HookExecutionDescriptor);
  event: HookEventName;
  matcher?: string;
  source?: string;
  sourceKind?: HookSourceKind;
  timeoutMs?: number;
}

export interface HookRunOptions {
  matchValue?: string;
  matchValues?: readonly string[];
  signal?: AbortSignal;
  /** Pass through the existing request admission set; undefined means a runtime-internal call. */
  offeredToolNames?: ReadonlySet<string>;
}

export interface HookRunResult {
  additionalContexts: string[];
  blockRequested?: boolean;
  hookPermissionDecisionReason?: string;
  permissionBehavior?: HookPermissionDecision;
  permissionRequestResult?: PermissionRequestHookDecision;
  preventContinuation?: boolean;
  stopShouldContinue?: boolean;
  stopReason?: string;
  updatedInput?: unknown;
  /** An AssistantDisplay hook's rewrite or hiding of the shown text (specs/hooks.md); the last hook wins. */
  displayOverride?: { text?: string; hide?: boolean };
  /** A PostToolUse replacement of an MCP tool result (specs/hooks.md); user hooks only. */
  updatedMcpToolOutput?: unknown;
  /** The hook source that replaced the result, shown in the tool result's metadata. */
  updatedMcpToolOutputSource?: string;
  /** A PostToolUse replacement of any tool's result; hooks registered through the SDK only (row 1758). */
  updatedToolOutput?: unknown;
  updatedToolOutputSource?: string;
}

export interface HookRunner {
  run(input: HookInput, options?: HookRunOptions): Promise<HookRunResult>;
  /**
   * The matchers of the hooks registered for an event (an empty string for a hook without one).
   * The runtime uses it to watch only what a hook asked for (FileChanged, ConfigChange).
   */
  matchersFor?(event: HookEventName): string[];
}

export interface HookRunnerOptions {
  defaultTimeoutMs?: number;
  emitEvent?: (event: SessionEvent) => Promise<void>;
  hooks?: HookRegistration[];
  logger?: Logger;
}

export interface ConfiguredHookRunnerOptions {
  config: HooksRuntimeConfig;
  emitEvent?: (event: SessionEvent) => Promise<void>;
  executionPort: ExecutionPort;
  getWorkingDirectory: () => string;
  /** The task's project (root and identity); plugin hooks run in its command sandbox (specs/mcp-sandbox.md). */
  getWorkspaceScope?: () => { workspaceRoot: string; workspaceIdentity?: string };
  logger?: Logger;
  workspaceHookAdmission?: WorkspaceHookRuntimeAdmissionPort;
  workspaceHookSnapshot?: WorkspaceHookBundleSnapshot;
}
