import { HookEventName } from "./hook-inputs.js";
import type { HookConfigSource, HookExecutionDescriptor, HookOutcome } from "./hook-inputs.js";
import type { ToolCallId } from "../interfaces/shared.js";
import { contractInteger } from "../schema-integer.js";
import { z } from "zod";

export interface HookPluginContext {
  dataPath: string;
  id: string;
  name: string;
  rootPath: string;
  /** Actual hooks.json/manifest source. Other plugin consumers may omit it. */
  sourcePath?: string;
}

/**
 * What happens when the hook itself fails (cannot start, times out, exits with a status other than
 * 0 or 2, or prints invalid hook JSON): `allow` (the default) records the failure and lets the action
 * continue; `block` denies the tool call, prompt or stop like exit code 2, naming the hook
 * (specs/hooks.md, "Fail-closed hooks").
 */
export type HookFailurePolicy = "allow" | "block";

export const HookFailurePolicySchema = z.enum(["allow", "block"]);

export interface HookCommandConfig {
  async?: boolean;
  command: string;
  enabled?: boolean;
  onFailure?: HookFailurePolicy;
  plugin?: HookPluginContext;
  shell?: true | string;
  /** Runtime-only provenance; the public config schema deliberately strips this field. */
  source?: HookConfigSource;
  statusMessage?: string;
  timeout?: number;
  timeoutMs?: number;
  type: "command";
}

export interface HookProcessConfig {
  args?: string[];
  command: string;
  enabled?: boolean;
  onFailure?: HookFailurePolicy;
  plugin?: HookPluginContext;
  /** Runtime-only provenance; the public config schema deliberately strips this field. */
  source?: HookConfigSource;
  statusMessage?: string;
  timeoutMs?: number;
  type: "process";
}

export type HookConfig = HookCommandConfig | HookProcessConfig;

export interface HookMatcherConfig {
  hooks: HookConfig[];
  matcher?: string;
}

export interface HooksRuntimeConfig {
  enabled: boolean;
  events: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  /**
   * Hooks from the administrator's managed-requirements.json (specs/managed-policy.md, "Managed
   * hooks"). Runtime-only: attached by the configuration factory after validation, never read from a
   * user or project file. They run whatever `enabled` says, before the other hooks of each event,
   * and every one carries an explicit `onFailure` (`block` unless the administrator wrote `allow`).
   */
  managed?: ManagedHooksRuntimeConfig;
  maxOutputBytes: number;
  timeoutMs: number;
}

export interface ManagedHooksRuntimeConfig {
  events: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  /** The managed requirements file the hooks came from. */
  path: string;
  /** The administrator's default timeout for these hooks, else the user's `timeoutMs`. */
  timeoutMs?: number;
}

export interface HooksRuntimeConfigPatch {
  enabled?: boolean;
  events?: Partial<Record<HookEventName, HookMatcherConfig[]>>;
  maxOutputBytes?: number;
  timeoutMs?: number;
}

export interface HookRunLifecyclePayload {
  agentName?: string;
  /** New events always carry this; optional keeps old persisted events replayable. */
  descriptor?: HookExecutionDescriptor;
  /** Sanitized human-readable reason when the Hook itself blocked execution. */
  blockReason?: string;
  durationMs?: number;
  errorCode?: string;
  errorMessage?: string;
  hookEventName: HookEventName;
  hookIndex: number;
  hookCount?: number;
  hookInvocationId?: string;
  hookRunId: string;
  hookSource?: string;
  matcher?: string;
  outcome?: HookOutcome;
  outputBytes?: number;
  requestId?: string;
  startedAt?: number;
  stderrPreview?: string;
  stdoutPreview?: string;
  toolCallId?: ToolCallId | string;
  toolName?: string;
  truncated?: boolean;
}

export const HookProcessConfigSchema = z.object({
  type: z.literal("process"),
  command: z.string().min(1),
  enabled: z.boolean().optional(),
  args: z.array(z.string()).optional(),
  timeoutMs: contractInteger().positive().optional(),
  statusMessage: z.string().optional(),
  onFailure: HookFailurePolicySchema.optional(),
});

export const HookCommandConfigSchema = z.object({
  type: z.literal("command"),
  command: z.string().min(1),
  enabled: z.boolean().optional(),
  async: z.boolean().optional(),
  shell: z.union([z.literal(true), z.string().min(1)]).optional(),
  timeout: z.number().positive().optional(),
  timeoutMs: contractInteger().positive().optional(),
  statusMessage: z.string().optional(),
  onFailure: HookFailurePolicySchema.optional(),
});

export const HookConfigSchema = z.discriminatedUnion("type", [
  HookProcessConfigSchema,
  HookCommandConfigSchema,
]);

export const HookMatcherConfigSchema = z.object({
  matcher: z.string().optional(),
  hooks: z.array(HookConfigSchema).min(1),
});

export const HooksRuntimeConfigPatchSchema = z.object({
  enabled: z.boolean().optional(),
  timeoutMs: contractInteger().positive().optional(),
  maxOutputBytes: contractInteger().positive().optional(),
  events: z
    .object({
      SessionStart: z.array(HookMatcherConfigSchema).optional(),
      UserPromptSubmit: z.array(HookMatcherConfigSchema).optional(),
      PreToolUse: z.array(HookMatcherConfigSchema).optional(),
      PermissionRequest: z.array(HookMatcherConfigSchema).optional(),
      PostToolUse: z.array(HookMatcherConfigSchema).optional(),
      PostToolUseFailure: z.array(HookMatcherConfigSchema).optional(),
      Stop: z.array(HookMatcherConfigSchema).optional(),
      SubagentStop: z.array(HookMatcherConfigSchema).optional(),
      PreCompact: z.array(HookMatcherConfigSchema).optional(),
      SessionEnd: z.array(HookMatcherConfigSchema).optional(),
      Notification: z.array(HookMatcherConfigSchema).optional(),
      PreModelSwitch: z.array(HookMatcherConfigSchema).optional(),
      PostModelSwitch: z.array(HookMatcherConfigSchema).optional(),
      Interrupt: z.array(HookMatcherConfigSchema).optional(),
      PostCompact: z.array(HookMatcherConfigSchema).optional(),
      CwdChanged: z.array(HookMatcherConfigSchema).optional(),
      FileChanged: z.array(HookMatcherConfigSchema).optional(),
      InstructionsLoaded: z.array(HookMatcherConfigSchema).optional(),
      ConfigChange: z.array(HookMatcherConfigSchema).optional(),
      WorkspaceFolderAdded: z.array(HookMatcherConfigSchema).optional(),
      StopFailure: z.array(HookMatcherConfigSchema).optional(),
      TaskCreated: z.array(HookMatcherConfigSchema).optional(),
      ElicitationResult: z.array(HookMatcherConfigSchema).optional(),
      PermissionDenied: z.array(HookMatcherConfigSchema).optional(),
      AssistantDisplay: z.array(HookMatcherConfigSchema).optional(),
    })
    .strict()
    .optional(),
});

export const DefaultHooksRuntimeConfig: HooksRuntimeConfig = {
  enabled: false,
  events: {},
  maxOutputBytes: 32768,
  timeoutMs: 60000,
};
