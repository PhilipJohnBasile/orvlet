import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveWorkspaceHookTimeoutMs } from "@orvlet/shared/workspace-hook-discovery";
import {
  CoreErrorType,
  HookEventName,
  createCoreError,
  type HookConfig,
  type HookInput,
  type HookPluginContext,
} from "@orvlet/contracts";

export async function createCompatibleHookStdin(input: HookInput): Promise<{
  cleanup: () => Promise<void>;
  value: string;
}> {
  const compatible: Record<string, unknown> = {
    ...input,
    agent_type: input.agentName,
    hook_event_name: input.hookEventName,
    permission_mode: input.mode,
    session_id: input.sessionId,
    // The prompt's turn id, for correlating hook calls with the caller's own records (row 1886).
    ...(input.turnId !== undefined ? { prompt_id: input.turnId } : {}),
  };
  const tempDir = await mkdtemp(join(tmpdir(), "orvlet-hook-"));
  const transcriptPath = join(tempDir, "transcript.jsonl");
  await writeFile(transcriptPath, formatTranscript(input), "utf8");
  compatible.transcript_path = transcriptPath;
  compatible.transcriptPath = transcriptPath;

  if ("toolName" in input) {

    // There is only a harmless alias; continue to keep Orvlet camelCase fields as an internal owner contract.
    compatible.tool_name = input.toolName;
    compatible.tool_input = input.toolInput;
    compatible.tool_use_id = input.toolCallId;
  }

  switch (input.hookEventName) {
    case HookEventName.PermissionRequest:
      compatible.permission_suggestions = input.permissionSuggestions;
      break;
    case HookEventName.PostToolUse:
      compatible.tool_response = input.toolResponse;
      break;
    case HookEventName.UserPromptSubmit:
      compatible.prompt_origin = input.promptOrigin ?? "user";
      break;
    case HookEventName.PostToolUseFailure:
      compatible.error_details = input.error;
      compatible.error = input.error.message;
      compatible.is_interrupt = input.isInterrupt;
      break;
    case HookEventName.Stop:
      compatible.last_assistant_message = input.responseText ?? input.responsePreview;
      compatible.stop_hook_active = input.stopHookActive;
      break;
    case HookEventName.SubagentStop:
      compatible.agent_id = input.agentId;
      compatible.agent_type = input.agentType;
      compatible.subagent_session_id = input.subagentSessionId;
      compatible.last_assistant_message = input.responseText ?? input.responsePreview;
      compatible.stop_hook_active = input.stopHookActive;
      break;
    case HookEventName.PreCompact:
      compatible.trigger = input.trigger;
      compatible.custom_instructions = input.customInstructions;
      break;
    case HookEventName.SessionEnd:
      compatible.reason = input.reason;
      break;
    case HookEventName.Notification:
      compatible.message = input.message;
      compatible.notification_type = input.notificationType;
      if (input.title !== undefined) compatible.title = input.title;
      break;
    case HookEventName.PreModelSwitch:
    case HookEventName.PostModelSwitch:
      compatible.from_model = input.fromModel;
      compatible.to_model = input.toModel;
      compatible.source = input.source;
      break;
    case HookEventName.Interrupt:
      compatible.trigger = input.trigger;
      compatible.phase = input.phase;
      break;
    case HookEventName.AssistantDisplay:
      compatible.message_id = input.messageId;
      compatible.assistant_message = input.text;
      break;
    case HookEventName.PostCompact:
      compatible.trigger = input.trigger;
      compatible.compact_trigger = input.compactTrigger;
      if (input.messagesAfter !== undefined) compatible.messages_after = input.messagesAfter;
      break;
    case HookEventName.CwdChanged:
      compatible.old_cwd = input.oldCwd;
      compatible.new_cwd = input.newCwd;
      break;
    case HookEventName.FileChanged:
      compatible.file_path = input.filePath;
      compatible.event = input.event;
      break;
    case HookEventName.InstructionsLoaded:
      compatible.file_path = input.filePath;
      compatible.load_reason = input.loadReason;
      break;
    case HookEventName.ConfigChange:
      compatible.source = input.source;
      compatible.file_path = input.filePath;
      break;
    case HookEventName.WorkspaceFolderAdded:
      compatible.folder_path = input.folderPath;
      break;
    case HookEventName.StopFailure:
      compatible.error = input.errorType;
      compatible.error_details = input.errorMessage;
      break;
    case HookEventName.TaskCreated:
      compatible.task_id = input.taskId;
      compatible.task_subject = input.subject;
      break;
    case HookEventName.ElicitationResult:
      compatible.mcp_server_name = input.serverName;
      compatible.action = input.action;
      compatible.elicitation_mode = input.elicitationMode;
      break;
    case HookEventName.PermissionDenied:
      compatible.reason = input.reason;
      break;
    case HookEventName.SessionStart:
    case HookEventName.PreToolUse:
      break;
  }

  return {
    value: `${JSON.stringify(compatible)}\n`,
    cleanup: async () => {
      await rm(tempDir, { force: true, recursive: true });
    },
  };
}

export function resolveHookTimeoutMs(hook: HookConfig, defaultTimeoutMs: number): number {
  return resolveWorkspaceHookTimeoutMs(hook, defaultTimeoutMs);
}

export function createPluginEnvOverlay(
  plugin: HookPluginContext | undefined,
  input: HookInput,
  workingDirectory: string,
) {
  const set: Record<string, string> = {
    CLAUDE_CODE_SESSION_ID: input.sessionId,
    CLAUDE_PROJECT_DIR: input.cwd || workingDirectory,
    CLAUDE_SESSION_ID: input.sessionId,
    ORVLET_PROJECT_DIR: input.cwd || workingDirectory,
    ORVLET_SESSION_ID: input.sessionId,
  };
  if (!plugin) return { set };
  return {
    set: {
      ...set,
      CLAUDE_PLUGIN_DATA: plugin.dataPath,
      CLAUDE_PLUGIN_ROOT: plugin.rootPath,
      ORVLET_PLUGIN_DATA: plugin.dataPath,
      ORVLET_PLUGIN_ID: plugin.id,
      ORVLET_PLUGIN_NAME: plugin.name,
      ORVLET_PLUGIN_ROOT: plugin.rootPath,
    },
  };
}

export function expandPluginVariables(
  value: string,
  plugin: HookPluginContext | undefined,
  input: HookInput,
  workingDirectory: string,
): string {
  const replacements: Record<string, string> = {
    CLAUDE_CODE_SESSION_ID: input.sessionId,
    CLAUDE_PROJECT_DIR: input.cwd || workingDirectory,
    CLAUDE_SESSION_ID: input.sessionId,
    ORVLET_PROJECT_DIR: input.cwd || workingDirectory,
    ORVLET_SESSION_ID: input.sessionId,
  };
  if (plugin) {
    replacements.CLAUDE_PLUGIN_DATA = plugin.dataPath;
    replacements.CLAUDE_PLUGIN_ROOT = plugin.rootPath;
    replacements.ORVLET_PLUGIN_DATA = plugin.dataPath;
    replacements.ORVLET_PLUGIN_ROOT = plugin.rootPath;
  }
  return value.replace(
    /\$\{(CLAUDE_CODE_SESSION_ID|CLAUDE_PLUGIN_DATA|CLAUDE_PLUGIN_ROOT|CLAUDE_PROJECT_DIR|CLAUDE_SESSION_ID|CLAUDE_SKILL_DIR|ORVLET_PLUGIN_DATA|ORVLET_PLUGIN_ROOT|ORVLET_PROJECT_DIR|ORVLET_SESSION_ID|ORVLET_SKILL_DIR)\}/gu,
    (_match, key: string) => {
      if (key === "CLAUDE_SKILL_DIR" || key === "ORVLET_SKILL_DIR") {
        // Hook has no active skill context; fail early rather than expanding environment variables to empty strings.
        throw createCoreError(
          CoreErrorType.ConfigurationError,
          `Hook variable requires a skill context: ${key}`,
          {
            context: {
              hookEventName: input.hookEventName,
              variable: key,
            },
            recoverable: true,
          },
        );
      }
      return replacements[key] ?? _match;
    },
  );
}

function formatTranscript(input: HookInput): string {
  if (input.hookEventName === HookEventName.Stop) {
    return formatMessageLine("assistant", input.responseText ?? input.responsePreview);
  }
  if (input.hookEventName === HookEventName.UserPromptSubmit) {
    return formatMessageLine("user", input.prompt);
  }
  return "";
}

function formatMessageLine(role: "assistant" | "user", text: string): string {
  return `${JSON.stringify({
    message: {
      content: [{ text, type: "text" }],
      role,
    },
  })}\n`;
}
