import { handleUsageCommand } from "./handlers/usage.js";
import { handleExportCommand } from "./handlers/export.js";
import { handleImportCommand } from "./handlers/import.js";
import { handleTasksCommand } from "./handlers/tasks.js";
import { handleConfigProvenanceCommand } from "./handlers/config-provenance.js";
import { handleLocalInspectionCommand } from "./handlers/local-inspection.js";
import type { TuiSubmitPrompt } from "@orvlet/tui";
import {
  formatAvailableCommandNames,
  listCustomCommandsForHelp,
} from "../command-center-custom.js";
import { formatNewSessionResult, formatResumeResult } from "./formatters.js";
import {
  handleDoctorCommand,
  handleLimitsCommand,
  handleRequestCommand,
  handleWarmCacheCommand,
} from "./handlers/diagnostics.js";
import { handleCustomCommand } from "./handlers/custom.js";
import { handleDwfCommand } from "./handlers/dwf.js";
import { handleEffortCommand } from "./handlers/effort.js";
import { handleExpertCommand } from "./handlers/expert.js";
import { handleTargetCommand } from "./handlers/goal.js";
import { handleMcpCommand } from "./handlers/mcp.js";
import { handleModeCommand } from "./handlers/mode.js";
import { handlePermissionsCommand } from "./handlers/permissions.js";
import { handleConfigCommand } from "./handlers/config.js";
import { handleModelCommand } from "./handlers/model.js";
import { handlePluginsCommand } from "./handlers/plugins.js";
import { handleSkillListCommand, resolveSkillNames } from "./handlers/skill.js";
import { handleTuiPreferenceCommand } from "./handlers/tui-preferences.js";
import { recordSlashCommandInHistory } from "./history.js";
import { attachCurrentSessionMetadata, normalizeTuiPromptInput } from "./metadata.js";
import {
  buildCheckpointSelection,
  buildSessionSelection,
  parseResumePickerArgs,
} from "./selections.js";
import {
  AVAILABLE_COMMANDS,
  buildManualSkillsPrompt,
  formatSlashCommandHelp,
  parseSlashCommand,
} from "./slash-commands.js";

import { modelSetupRequiredResponse } from "../tui-model-availability.js";
import type { CommandCenterDeps } from "./types.js";

export function createCommandCenter(deps: CommandCenterDeps): TuiSubmitPrompt {
  return async (input, options) => {
    const promptInput = normalizeTuiPromptInput(input);
    const command = parseSlashCommand(promptInput.text);
    const hasAttachments = (promptInput.attachments?.length ?? 0) > 0;

    if (!command) {
      if (await isModelSetupRequired(deps)) {
        return {
          modelSetupRequired: true,
          mode: deps.getMode?.(),
          response: modelSetupRequiredResponse(deps.getLocale?.()),
        };
      }
      const app = await deps.getApp();
      return attachCurrentSessionMetadata(await app.submitPrompt(input, options), deps, app);
    }

    if (command.type === "known" && command.name === "debug-config") {
      return handleConfigProvenanceCommand(command.args, deps);
    }

    // These commands inspect locally; attachments are not sent or consumed.
    if (
      command.type === "known" &&
      ["context", "diff", "mention"].includes(command.name)
    ) {
      return handleLocalInspectionCommand(promptInput.text, deps, options.abortSignal);
    }

    if (hasAttachments) {
      return {
        mode: deps.getMode?.(),
        response: "Image attachments are only supported for normal prompts.",
      };
    }

    if (command.type === "unknown") {
      const customResult = await handleCustomCommand(command.rawName, command.args, deps, options);
      if (customResult) {
        await recordSlashCommandInHistory(deps, promptInput.text, command);
        return customResult;
      }
      const customCommands = await listCustomCommandsForHelp(deps);
      return {
        mode: deps.getMode?.(),
        response: `Unknown command: /${command.rawName}. Available commands: ${formatAvailableCommandNames(AVAILABLE_COMMANDS, customCommands)}.`,
      };
    }

    const openTask = async (sessionId: string, workingDirectory?: string) => {
      const app = await deps.resumeApp(sessionId, workingDirectory);
      const resumed = await app.resume({ onEvent: options.onEvent });
      const restoredMessages = await app.loadSessionTranscript?.();
      return {
        mode: deps.getMode?.(), locale: app.getLocale?.(), model: app.getModel?.(),
        theme: app.getTheme?.(), thoughtLevel: app.getThoughtLevel?.(), sessionId: app.sessionId,
        traceId: resumed.traceId ?? app.traceId,
        ...(restoredMessages ? { restoredMessages, resetSessionProjection: true } : {}),
        response: formatResumeResult(app.sessionId, resumed),
      };
    };
    const result = await (async () => {
      if (command.name === "usage") return handleUsageCommand(command.args, deps);
      if (command.name === "export") return handleExportCommand(command.args, deps);
      if (command.name === "import") return handleImportCommand(command.args, deps, openTask);
      if (command.name === "tasks") return handleTasksCommand(command.args, deps, openTask);
      if (command.name === "help") {
        const customCommands = await listCustomCommandsForHelp(deps);
        return {
          mode: deps.getMode?.(),
          response: formatSlashCommandHelp(command.args, customCommands),
        };
      }

      if (
        command.name === "statusline" ||
        command.name === "title" ||
        command.name === "vim" ||
        command.name === "theme" ||
        command.name === "look" ||
        command.name === "notifications" ||
        command.name === "raw" ||
        command.name === "leader" ||
        command.name === "pets" ||
        command.name === "screen-reader"
      ) {
        return handleTuiPreferenceCommand(command.name, command.args, deps);
      }

      if (command.name === "doctor") {
        return handleDoctorCommand(command.args, deps);
      }

      if (command.name === "request") {
        return handleRequestCommand(command.args, deps);
      }

      if (command.name === "limits") {
        return handleLimitsCommand(command.args, deps);
      }

      if (command.name === "warm-cache") {
        return handleWarmCacheCommand(command.args, deps);
      }

      if (command.name === "compact") {
        const app = await deps.getApp();
        const prompt = command.args ? `/compact ${command.args}` : "/compact";
        return attachCurrentSessionMetadata(await app.submitPrompt(prompt, options), deps, app);
      }

      if (command.name === "reset-cache") {
        // specs/provider-neutral-models.md "/reset-cache": a local runtime command, submitted like /reload.
        const app = await deps.getApp();
        return attachCurrentSessionMetadata(await app.submitPrompt("/reset-cache", options), deps, app);
      }

      if (command.name === "reload") {
        // specs/reload-command.md: a local runtime command, submitted like /compact.
        const app = await deps.getApp();
        return attachCurrentSessionMetadata(await app.submitPrompt("/reload", options), deps, app);
      }

      if (command.name === "cd" || command.name === "pwd") {
        // specs/core-slash-commands.md, "Working folder": the runtime owns the task's working folder.
        const app = await deps.getApp();
        const prompt = command.name === "cd" && command.args ? `/cd ${command.args}` : `/${command.name}`;
        return attachCurrentSessionMetadata(await app.submitPrompt(prompt, options), deps, app);
      }

      if (command.name === "decide" || command.name === "classify") {
        // specs/typed-decisions.md, specs/content-policy-classification.md: runtime commands, submitted like /pwd.
        const app = await deps.getApp();
        const prompt = command.args ? `/${command.name} ${command.args}` : `/${command.name}`;
        return attachCurrentSessionMetadata(await app.submitPrompt(prompt, options), deps, app);
      }

      if (command.name === "init") {
        const app = await deps.getApp();
        const prompt = command.args ? `/init ${command.args}` : "/init";
        // TUI known slash command If there is no clear branch, it will fall to the end of the document
        // resume to the bottom./init is normal prompt command, must be delivered app.submitPrompt
        // entered bootstrap resolver, Talent and app --stdio Repeat the same set of logic.
        return attachCurrentSessionMetadata(await app.submitPrompt(prompt, options), deps, app);
      }

      if (command.name === "expert") {
        return handleExpertCommand(command.args, deps, options);
      }

      if (command.name === "effort") {
        return handleEffortCommand(command.args, deps);
      }

      if (command.name === "dwf") {
        return handleDwfCommand(command.args, deps);
      }

      if (command.name === "rewind") {
        const app = await deps.getApp();
        if (command.args.length === 0 && app.listCheckpoints) {
          return {
            mode: deps.getMode?.(),
            response: "Select a checkpoint to rewind.",
            selection: buildCheckpointSelection("rewind", await app.listCheckpoints({ limit: 50 })),
          };
        }
        const prompt = command.args ? `/rewind ${command.args}` : "/rewind";
        return attachCurrentSessionMetadata(await app.submitPrompt(prompt, options), deps, app);
      }

      if (command.name === "fork") {
        if (command.args.length === 0) {
          const app = await deps.getApp();
          if (app.listCheckpoints) {
            return {
              mode: deps.getMode?.(),
              response: "Select a checkpoint to fork.",
              selection: buildCheckpointSelection("fork", await app.listCheckpoints({ limit: 50 })),
            };
          }
        }
        const targetCheckpointId = parseForkTarget(command.args);
        if (deps.forkApp) {
          const result = await deps.forkApp(targetCheckpointId);
          return {
            mode: deps.getMode?.(),
            response: result.response,
            traceId: undefined,
          };
        }

        const app = await deps.getApp();
        const prompt = targetCheckpointId ? `/fork ${targetCheckpointId}` : "/fork latest";
        return attachCurrentSessionMetadata(await app.submitPrompt(prompt, options), deps, app);
      }

      if (command.name === "mode") {
        return handleModeCommand(command.args, deps);
      }

      if (command.name === "config") {
        return handleConfigCommand(command.args, deps);
      }

      if (command.name === "permissions") {
        return handlePermissionsCommand(command.args, deps);
      }

      if (command.name === "mcp") {
        return handleMcpCommand(command.args, deps);
      }

      if (command.name === "plugins") {
        return handlePluginsCommand(command.args, deps);
      }

      if (command.name === "model") {
        return handleModelCommand(command.args, deps, promptInput.modelSelection);
      }

      if (command.name === "goal") {
        return handleTargetCommand(command.args, deps, options);
      }

      if (command.name === "new") {
        if (command.args.length > 0) {
          return {
            mode: deps.getMode?.(),
            response: "Usage: /new",
            exitCode: 1 as const,
          };
        }
        if (!deps.newApp) {
          return {
            mode: deps.getMode?.(),
            response: "Creating a new session is not available in this client.",
            exitCode: 1 as const,
          };
        }

        const app = await deps.newApp();
        return {
          mode: deps.getMode?.(),
          locale: app.getLocale?.(),
          model: app.getModel?.(),
          theme: app.getTheme?.(),
          resetSessionProjection: true,
          response: formatNewSessionResult(app.sessionId),
          sessionId: app.sessionId,
          thoughtLevel: app.getThoughtLevel?.(),
          traceId: app.traceId,
        };
      }

      if (command.name === "skill") {
        if (!command.skillName) {
          return handleSkillListCommand(deps);
        }
        // `/skill a,b task` loads up to six skills in order (specs/tui-v508-terminal-additions.md).
        const resolved = await resolveSkillNames(command.skillName, deps);
        if ("refusal" in resolved) return { mode: deps.getMode?.(), response: resolved.refusal };
        const app = await deps.getApp();
        return attachCurrentSessionMetadata(
          await app.submitPrompt(buildManualSkillsPrompt(resolved.names, command.task), options),
          deps,
          app,
        );
      }

      const pickerOptions =
        command.name === "resume" ? parseResumePickerArgs(command.args) : undefined;
      if (
        command.name === "resume" &&
        command.rawName === "resume" &&
        pickerOptions &&
        deps.listSessions
      ) {
        return {
          mode: deps.getMode?.(),
          response: "Select a session to resume.",
          selection: buildSessionSelection(
            await deps.listSessions({ all: pickerOptions.all, ...(pickerOptions.repo ? { repo: true } : {}) }),
            pickerOptions,
          ),
        };
      }

      const app = await deps.resumeApp(command.args || undefined);
      const result = await app.resume({
        onEvent: options.onEvent,
      });
      const restoredMessages = app.loadSessionTranscript
        ? await app.loadSessionTranscript()
        : undefined;

      return {
        mode: deps.getMode?.(),
        locale: app.getLocale?.(),
        model: app.getModel?.(),
        theme: app.getTheme?.(),
        ...(restoredMessages !== undefined
          ? {
              resetSessionProjection: true,
              restoredMessages,
            }
          : {}),
        response: formatResumeResult(app.sessionId, result),
        thoughtLevel: app.getThoughtLevel?.(),
        traceId: result.traceId ?? app.traceId,
      };
    })();

    await recordSlashCommandInHistory(deps, promptInput.text, command);
    return result;
  };
}

function parseForkTarget(args: string): string | undefined {
  const trimmed = args.trim();
  if (trimmed.length === 0 || trimmed === "latest") return undefined;
  return trimmed;
}

async function isModelSetupRequired(deps: CommandCenterDeps): Promise<boolean> {
  if (!deps.hasSelectableModels) return false;
  try {
    return !(await deps.hasSelectableModels());
  } catch {
    return false;
  }
}
