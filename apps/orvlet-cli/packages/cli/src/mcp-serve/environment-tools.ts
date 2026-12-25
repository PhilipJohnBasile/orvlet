// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Control MCP tools `environment_read` and `environment_preferences_update` for `orvlet mcp serve`
// (specs/mcp-server-mode.md, row 3301). Enforces strict schema validation, zero credential leakage,
// live default/full-access caller authorization on writes, and permission-mode preservation.
import { randomUUID } from "node:crypto";
import { chmod, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import type { Tool } from "@modelcontextprotocol/server";
import type { McpBridgeClientInfo, McpBridgeMethod, McpBridgeParams, McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { z } from "zod";
import type { ProjectToolResult } from "./project-tools.js";

const CUSTOM_INSTRUCTIONS_READ_CAP = 4_000;
const CUSTOM_INSTRUCTIONS_MAX_CHARS = 16_000;
const ENVIRONMENT_ID_MAX_CHARS = 128;
export const DEFAULT_ENVIRONMENT_ID = "local";

export type DefaultThreadEnvMode = "local" | "worktree";
export type BackgroundActivityProfile = "balanced" | "performance" | "battery-saver";
export type SourceControlWritingStyleMode = "repo_conventions" | "conventional_commits" | "custom";
export type EnvironmentCallerMode = "default" | "full-access" | "plan" | "read-only";

export interface EnvironmentPreferences {
  readonly defaultThreadEnvMode: DefaultThreadEnvMode;
  readonly newWorktreesStartFromOrigin: boolean;
  readonly enableProviderUpdateChecks: boolean;
  readonly backgroundActivity: { readonly profile: BackgroundActivityProfile };
  readonly sourceControlWritingStyle: {
    readonly mode: SourceControlWritingStyleMode;
    readonly followChangeRequestTemplates: boolean;
    readonly customInstructions: string;
  };
}

export interface EnvironmentPreferencesPatch {
  readonly defaultThreadEnvMode?: DefaultThreadEnvMode;
  readonly newWorktreesStartFromOrigin?: boolean;
  readonly enableProviderUpdateChecks?: boolean;
  readonly backgroundActivity?: { readonly profile: BackgroundActivityProfile };
  readonly sourceControlWritingStyle?: {
    readonly mode?: SourceControlWritingStyleMode;
    readonly followChangeRequestTemplates?: boolean;
    readonly customInstructions?: string;
  };
}

export interface EnvironmentIdentity {
  readonly environmentId: string;
  readonly label: string;
  readonly serverVersion: string;
  readonly platform: NodeJS.Platform;
}

export interface EnvironmentCallerVerification {
  readonly live: boolean;
  readonly mode: EnvironmentCallerMode | string;
}

export interface EnvironmentToolsBackend {
  getIdentity(): Promise<EnvironmentIdentity> | EnvironmentIdentity;
  readPreferences(): Promise<EnvironmentPreferences>;
  updatePreferences(patch: EnvironmentPreferencesPatch): Promise<EnvironmentPreferences>;
  verifyCallerAccess?(input: { readonly callerTaskId: string; readonly client: McpBridgeClientInfo }): Promise<EnvironmentCallerVerification>;
}

export const DEFAULT_ENVIRONMENT_PREFERENCES: EnvironmentPreferences = {
  defaultThreadEnvMode: "local",
  newWorktreesStartFromOrigin: true,
  enableProviderUpdateChecks: true,
  backgroundActivity: { profile: "balanced" },
  sourceControlWritingStyle: { mode: "repo_conventions", followChangeRequestTemplates: true, customInstructions: "" },
};

const storedPreferencesSchema = z.object({
  backgroundActivityRequestId: z.string().uuid().optional(),
  defaultThreadEnvMode: z.enum(["local", "worktree"]).default("local"),
  newWorktreesStartFromOrigin: z.boolean().default(true),
  enableProviderUpdateChecks: z.boolean().default(true),
  backgroundActivity: z.object({ profile: z.enum(["balanced", "performance", "battery-saver"]).default("balanced") }).default({ profile: "balanced" }),
  sourceControlWritingStyle: z.object({
    mode: z.enum(["repo_conventions", "conventional_commits", "custom"]).default("repo_conventions"),
    followChangeRequestTemplates: z.boolean().default(true),
    customInstructions: z.string().max(CUSTOM_INSTRUCTIONS_MAX_CHARS).default(""),
  }).default({ mode: "repo_conventions", followChangeRequestTemplates: true, customInstructions: "" }),
}).strip();

/** Strictly projects only allowlisted non-secret preference fields with bounded customInstructions. */
export function projectEnvironmentPreferences(prefs: EnvironmentPreferences) {
  const chars = Array.from(prefs.sourceControlWritingStyle.customInstructions);
  return {
    default_thread_env_mode: prefs.defaultThreadEnvMode,
    new_worktrees_start_from_origin: prefs.newWorktreesStartFromOrigin,
    enable_provider_update_checks: prefs.enableProviderUpdateChecks,
    background_activity: { profile: prefs.backgroundActivity.profile },
    source_control_writing_style: {
      mode: prefs.sourceControlWritingStyle.mode,
      follow_change_request_templates: prefs.sourceControlWritingStyle.followChangeRequestTemplates,
      custom_instructions: chars.slice(0, CUSTOM_INSTRUCTIONS_READ_CAP).join(""),
      truncated: chars.length > CUSTOM_INSTRUCTIONS_READ_CAP,
    },
  };
}

/** Normalizes Orvlet / T3 caller mode labels to determine whether environment writes are permitted. */
export function isAllowedEnvironmentWriteCallerMode(mode: string): boolean {
  const normalized = mode.trim().toLowerCase();
  return ["default", "full-access", "build", "ask", "edit", "autoedit", "yolo", "turbo"].includes(normalized);
}

function resolvePreferencesFilePath(env: NodeJS.ProcessEnv): string {
  const override = env.ORVLET_ENVIRONMENT_PREFERENCES_FILE?.trim();
  if (override) return override;
  const home = env.ORVLET_DESKTOP_HOME_DIR?.trim() || env.HOME?.trim() || homedir();
  return join(home, ".orvlet", "v2", "environment-preferences.json");
}

/** Local-first atomic JSON preferences store (`0600`) that persists only non-secret environment preferences. */
export function createLocalEnvironmentBackend(options: {
  readonly version: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly environmentId?: string;
  readonly label?: string;
  readonly platform?: NodeJS.Platform;
}): EnvironmentToolsBackend {
  const filePath = resolvePreferencesFilePath(options.env ?? process.env);
  const identity: EnvironmentIdentity = {
    environmentId: options.environmentId ?? DEFAULT_ENVIRONMENT_ID,
    label: options.label ?? (hostname().trim() || "Local Orvlet"),
    serverVersion: options.version,
    platform: options.platform ?? process.platform,
  };
  let writeQueue: Promise<unknown> = Promise.resolve();

  const readFilePreferences = async (writing = false): Promise<z.infer<typeof storedPreferencesSchema>> => {
    try {
      return storedPreferencesSchema.parse(JSON.parse(await readFile(filePath, "utf8")));
    } catch (error) {
      if (writing && (error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Repair the local environment preferences file before changing it.");
      }
      return { ...DEFAULT_ENVIRONMENT_PREFERENCES };
    }
  };

  return {
    getIdentity: () => identity,
    async readPreferences(): Promise<EnvironmentPreferences> {
      await writeQueue;
      return readFilePreferences();
    },
    updatePreferences(patch: EnvironmentPreferencesPatch): Promise<EnvironmentPreferences> {
      const next = writeQueue.then(async () => {
        const current = await readFilePreferences(true);
        const validated = storedPreferencesSchema.parse({
          defaultThreadEnvMode: patch.defaultThreadEnvMode ?? current.defaultThreadEnvMode,
          newWorktreesStartFromOrigin: patch.newWorktreesStartFromOrigin ?? current.newWorktreesStartFromOrigin,
          enableProviderUpdateChecks: patch.enableProviderUpdateChecks ?? current.enableProviderUpdateChecks,
          backgroundActivity: { profile: patch.backgroundActivity?.profile ?? current.backgroundActivity.profile },
          backgroundActivityRequestId: patch.backgroundActivity ? randomUUID() : current.backgroundActivityRequestId,
          sourceControlWritingStyle: {
            mode: patch.sourceControlWritingStyle?.mode ?? current.sourceControlWritingStyle.mode,
            followChangeRequestTemplates: patch.sourceControlWritingStyle?.followChangeRequestTemplates ?? current.sourceControlWritingStyle.followChangeRequestTemplates,
            customInstructions: patch.sourceControlWritingStyle?.customInstructions ?? current.sourceControlWritingStyle.customInstructions,
          },
        });
        await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
        const tempPath = `${filePath}.${randomUUID()}.tmp`;
        try {
          await writeFile(tempPath, `${JSON.stringify(validated, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
          await chmod(tempPath, 0o600);
          await rename(tempPath, filePath);
          await chmod(filePath, 0o600);
        } catch (error) {
          await unlink(tempPath).catch(() => undefined);
          throw error;
        }
        return validated;
      });
      writeQueue = next.catch(() => undefined);
      return next;
    },
  };
}

export const TOOL_ENVIRONMENT_READ: Tool = {
  name: "environment_read",
  title: "Read server identity and environment preferences",
  description: "Read this Orvlet server's identity and environment-wide preferences (without credentials or secrets). Use list_models for providers and models.",
  inputSchema: {
    type: "object",
    properties: { environment_id: { type: "string", minLength: 1, maxLength: ENVIRONMENT_ID_MAX_CHARS, description: "Optional environment id to verify against this server." } },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
};

export const TOOL_ENVIRONMENT_PREFERENCES_UPDATE: Tool = {
  name: "environment_preferences_update",
  title: "Update environment-wide preferences",
  description:
    "Update environment-wide preferences. Requires a live running default or full-access caller task (refused for subagents, plan, or read-only callers). Preserves existing task permission modes. Omitted fields remain unchanged; custom_instructions: '' clears it.",
  inputSchema: {
    type: "object",
    properties: {
      environment_id: { type: "string", minLength: 1, maxLength: ENVIRONMENT_ID_MAX_CHARS },
      caller_task_id: { type: "string", minLength: 1, maxLength: 512 },
      default_thread_env_mode: { type: "string", enum: ["local", "worktree"] },
      new_worktrees_start_from_origin: { type: "boolean" },
      enable_provider_update_checks: { type: "boolean" },
      background_activity: { type: "object", properties: { profile: { type: "string", enum: ["balanced", "performance", "battery-saver"] } }, required: ["profile"], additionalProperties: false },
      source_control_writing_style: {
        type: "object",
        properties: {
          mode: { type: "string", enum: ["repo_conventions", "conventional_commits", "custom"] },
          follow_change_request_templates: { type: "boolean" },
          custom_instructions: { type: "string", maxLength: CUSTOM_INSTRUCTIONS_MAX_CHARS },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
};

export const ENVIRONMENT_TOOLS: readonly Tool[] = [TOOL_ENVIRONMENT_READ, TOOL_ENVIRONMENT_PREFERENCES_UPDATE];

export const environmentInputSchemas = {
  environment_read: z.object({ environment_id: z.string().trim().min(1).max(ENVIRONMENT_ID_MAX_CHARS).optional() }).strict(),
  environment_preferences_update: z.object({
    environment_id: z.string().trim().min(1).max(ENVIRONMENT_ID_MAX_CHARS).optional(),
    caller_task_id: z.string().trim().min(1).max(512).optional(),
    default_thread_env_mode: z.enum(["local", "worktree"]).optional(),
    new_worktrees_start_from_origin: z.boolean().optional(),
    enable_provider_update_checks: z.boolean().optional(),
    background_activity: z.object({ profile: z.enum(["balanced", "performance", "battery-saver"]) }).strict().optional(),
    source_control_writing_style: z.object({
      mode: z.enum(["repo_conventions", "conventional_commits", "custom"]).optional(),
      follow_change_request_templates: z.boolean().optional(),
      custom_instructions: z.string().max(CUSTOM_INSTRUCTIONS_MAX_CHARS).optional(),
    }).strict().refine(
      (v) => v.mode !== undefined || v.follow_change_request_templates !== undefined || v.custom_instructions !== undefined,
      { message: "Provide at least one source_control_writing_style field." },
    ).optional(),
  }).strict().refine(
    (v) =>
      v.default_thread_env_mode !== undefined || v.new_worktrees_start_from_origin !== undefined ||
      v.enable_provider_update_checks !== undefined || v.background_activity !== undefined ||
      v.source_control_writing_style !== undefined,
    { message: "Provide at least one environment preference to update." },
  ),
} as const;

export type EnvironmentToolName = keyof typeof environmentInputSchemas;
export function isEnvironmentToolName(name: string): name is EnvironmentToolName {
  return name === "environment_read" || name === "environment_preferences_update";
}

type Bridge = <M extends McpBridgeMethod>(method: M, params: McpBridgeParams<M>, client: McpBridgeClientInfo) => Promise<McpBridgeResult<M>>;

export async function runEnvironmentTool(
  name: EnvironmentToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
  options: { readonly backend: EnvironmentToolsBackend; readonly defaultTaskId?: string; readonly isSubagent?: boolean; readonly callerMode?: EnvironmentCallerMode },
): Promise<ProjectToolResult> {
  const identity = await options.backend.getIdentity();
  if (name === "environment_read") {
    const args = input as z.infer<(typeof environmentInputSchemas)["environment_read"]>;
    if (args.environment_id !== undefined && args.environment_id !== identity.environmentId) {
      return { error: `Unknown environment_id "${args.environment_id}". This server is "${identity.environmentId}".` };
    }
    const prefs = await options.backend.readPreferences();
    return { value: { environment_id: identity.environmentId, label: identity.label, server_version: identity.serverVersion, platform: identity.platform, preferences: projectEnvironmentPreferences(prefs) } };
  }

  const args = input as z.infer<(typeof environmentInputSchemas)["environment_preferences_update"]>;
  if (args.environment_id !== undefined && args.environment_id !== identity.environmentId) {
    return { error: `Unknown environment_id "${args.environment_id}". This server is "${identity.environmentId}".` };
  }
  if (options.isSubagent === true) return { error: "Subagents cannot update environment-wide preferences." };
  const callerTaskId = (args.caller_task_id ?? options.defaultTaskId)?.trim();
  if (!callerTaskId) {
    return { error: "environment_preferences_update requires a live running task caller: pass caller_task_id (or start orvlet mcp serve with --task-id)." };
  }

  const boundId = options.defaultTaskId?.trim();
  if (boundId && callerTaskId !== boundId) {
    return { error: "Only the live running caller task bound to this server may change preferences." };
  }
  if (options.callerMode !== undefined && !isAllowedEnvironmentWriteCallerMode(options.callerMode)) {
    return { error: "Only a default or full-access caller may change preferences." };
  }
  let liveMode: string | undefined;
  if (options.backend.verifyCallerAccess) {
    const verified = await options.backend.verifyCallerAccess({ callerTaskId, client });
    if (!verified.live) return { error: "environment_preferences_update requires a live running caller task." };
    liveMode = verified.mode;
  } else {
    const { task } = await bridge("tasks.read", { taskId: callerTaskId }, client);
    if (task.taskId !== callerTaskId || task.status !== "running") {
      return { error: "environment_preferences_update requires a live running caller task." };
    }
    liveMode = task.environmentCallerMode;
  }
  if (!liveMode || !isAllowedEnvironmentWriteCallerMode(liveMode)) {
    const reason = liveMode === "plan" ? "Plan mode is active." : "Write access could not be verified.";
    return { error: `Only a default or full-access caller may change preferences. ${reason}` };
  }

  const style = args.source_control_writing_style;
  const updated = await options.backend.updatePreferences({
    ...(args.default_thread_env_mode !== undefined ? { defaultThreadEnvMode: args.default_thread_env_mode } : {}),
    ...(args.new_worktrees_start_from_origin !== undefined ? { newWorktreesStartFromOrigin: args.new_worktrees_start_from_origin } : {}),
    ...(args.enable_provider_update_checks !== undefined ? { enableProviderUpdateChecks: args.enable_provider_update_checks } : {}),
    ...(args.background_activity !== undefined ? { backgroundActivity: args.background_activity } : {}),
    ...(style !== undefined
      ? {
          sourceControlWritingStyle: {
            ...(style.mode !== undefined ? { mode: style.mode } : {}),
            ...(style.follow_change_request_templates !== undefined ? { followChangeRequestTemplates: style.follow_change_request_templates } : {}),
            ...(style.custom_instructions !== undefined ? { customInstructions: style.custom_instructions } : {}),
          },
        }
      : {}),
  });
  return { value: projectEnvironmentPreferences(updated) };
}
