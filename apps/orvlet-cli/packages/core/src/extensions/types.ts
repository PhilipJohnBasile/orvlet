// Contract between the agent runtime and the extension host (specs/extensions.md). The host
// (bootstrap) loads extensions and implements every `invoke` with its own error isolation and
// timeouts; the runtime only maps extensions onto tools, hooks and the context message.
import type { JsonSchema } from "@orvlet/contracts";

export const MAX_EXTENSION_COMPACTION_INPUT_BYTES = 16 * 1024 * 1024;
export const MAX_EXTENSION_COMPACTION_SUMMARY_CHARS = 80_000;

export type ExtensionToolRating = "read" | "write" | "exec";

export interface ExtensionToolCallContext {
  cwd: string;
  workspaceRoot: string;
  sessionId: string;
  signal: AbortSignal;
}

export interface ExtensionToolResult {
  content: string;
  isError: boolean;
  /** Optional rendering for the user (specs/extensions.md, "Result display"); never sent to the model. */
  display?: { format: "markdown"; markdown: string } | { format: "table"; columns: string[]; rows: string[][] };
}

export interface ExtensionToolDefinition {
  extensionId: string;
  extensionName: string;
  /** The name the extension registered. */
  name: string;
  /** The name the model sees: `ext__<extension name>__<name>`. */
  modelName: string;
  description: string;
  inputSchema: JsonSchema;
  rating: ExtensionToolRating;
  timeoutMs: number;
  /** Never throws: failures come back as `{ isError: true }`. */
  invoke(input: unknown, context: ExtensionToolCallContext): Promise<ExtensionToolResult>;
}

/** Extension event names and the hook events they mirror (specs/hooks.md). */
export const EXTENSION_EVENT_HOOKS = {
  session_start: "SessionStart",
  user_prompt_submit: "UserPromptSubmit",
  tool_call: "PreToolUse",
  tool_result: "PostToolUse",
  tool_error: "PostToolUseFailure",
  stop: "Stop",
  subagent_stop: "SubagentStop",
  pre_compact: "PreCompact",
  session_end: "SessionEnd",
  notification: "Notification",
} as const;

export type ExtensionEventName = keyof typeof EXTENSION_EVENT_HOOKS;

export const EXTENSION_EVENT_NAMES = Object.keys(EXTENSION_EVENT_HOOKS) as ExtensionEventName[];

export interface ExtensionInterception {
  /** Deny the tool call with this reason. */
  block?: string;
  /** Continue with this input instead (validated again by the executor). */
  input?: Record<string, unknown>;
}

export interface ExtensionEventHandlerDefinition {
  extensionId: string;
  event: ExtensionEventName;
  /** Only for `tool_call` of an extension the user allowed to intercept tool calls. */
  intercept: boolean;
  /** Never throws; returns the handler's interception (ignored unless `intercept`). */
  invoke(payload: Record<string, unknown>, signal?: AbortSignal): Promise<ExtensionInterception | undefined>;
}

export interface ExtensionContextProviderDefinition {
  extensionId: string;
  name: string;
  /** Never throws; returns the provider's text or an empty string. */
  invoke(input: { cwd: string; workspaceRoot: string; sessionId: string }): Promise<string>;
}

export interface ExtensionCompactionInput {
  /** Detached JSON entries selected by the runtime for this compaction. */
  entries: readonly unknown[];
  workspacePath: string;
  sessionId: string;
  trigger: string;
  signal: AbortSignal;
}

export type ExtensionCompactionInvocationResult =
  | { ok: true; summary: string }
  | { ok: false; cancelled?: boolean };

export interface ExtensionCompactionProviderDefinition {
  extensionId: string;
  name: string;
  /** Never throws; failures and invalid output are recorded by the extension host. */
  invoke(input: ExtensionCompactionInput): Promise<ExtensionCompactionInvocationResult>;
}

/**
 * The task's per-session keyed instruction store as extensions reach it
 * (specs/plugin-keyed-instructions.md). The runtime binds it when the task starts; calls made while
 * no task is running are refused with a sentence.
 */
export interface ExtensionInstructionSink {
  /** Adds or replaces an entry. Returns an error sentence, or undefined when stored. */
  set(pluginId: string, key: string, text: string): string | undefined;
  remove(pluginId: string, key: string): boolean;
}

/**
 * The `orvlet.sessionInstructions` API an extension receives (specs/extensions.md, "The API";
 * specs/plugin-keyed-instructions.md). Only an extension inside a plugin may use it; the key is
 * scoped to that plugin.
 */
export interface ExtensionSessionInstructionsApi {
  /** Adds or replaces an entry. Returns an error sentence, or undefined when stored. */
  set(key: string, text: string): string | undefined;
  remove(key: string): boolean;
}

/** What a task's runtime receives from the extensions loaded for it. */
export interface RuntimeExtensionPort {
  tools(): readonly ExtensionToolDefinition[];
  eventHandlers(): readonly ExtensionEventHandlerDefinition[];
  contextProviders(): readonly ExtensionContextProviderDefinition[];
  compactionProviders(): readonly ExtensionCompactionProviderDefinition[];
  /**
   * The runtime gives extensions the task's keyed instruction store; called once when the task
   * starts and with undefined when it shuts down.
   */
  setInstructionSink?(sink: ExtensionInstructionSink | undefined): void;
  /**
   * Reads which extensions are enabled now (Settings → Extensions), loading newly enabled ones and
   * withholding disabled ones from `tools()` and commands (specs/skill-catalog-idle-refresh.md). Called at the
   * task's idle point; never throws.
   */
  refresh?(): Promise<void>;
}

export function isExtensionToolName(name: string): boolean {
  return name.startsWith("ext__");
}
