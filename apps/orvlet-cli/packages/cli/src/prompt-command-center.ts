import { createTaskCommandDeps } from "./task-command-deps.js";
import { readWorkspaceDiff } from "./workspace-diff.js";
// Slash commands in `orvlet -p`: which ones go to the command center instead of the model, and
// running them headless (split from prompt-command.ts; behavior unchanged).
import { formatJson } from "@orvlet/core";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import type { CliPermissionMode, ModeCapableApp, RunDependencies } from "./cli-types.js";
import { createCommandCenter, type CommandCenterApp, type SlashCommand } from "./command-center.js";
import { wantsJsonSummary } from "./prompt-output-format.js";

const TARGET_SELECTION_UNAVAILABLE_ERROR =
  "Headless goal commands cannot open an interactive replacement picker. Re-run with --target-replace or use /goal replace <objective>.";

const customCommandNotFoundPattern = /not found/i;

/** headless This is below slash Command to go command-center Not normal prompt The path? */
export async function routesToPromptCommandCenter(
  slashCommand: SlashCommand,
  deps: RunDependencies,
): Promise<boolean> {
  if (slashCommand.type === "known") {
    // The TUI preference commands answer that they are TUI-only instead of reaching the model.
    return [
      "usage", "export", "import", "tasks",
      "debug-config",
      "context",
      "diff",
      "mention",
      "model",
      "new",
      "expert",
      "goal",
      "statusline",
      "title",
      "vim",
      "theme",
      "look",
      "notifications",
      "raw",
      "leader",
      "pets",
      "screen-reader",
    ].includes(slashCommand.name);
  }
  return !(await isResolvableCustomCommand(deps, slashCommand.rawName));
}

async function isResolvableCustomCommand(deps: RunDependencies, name: string): Promise<boolean> {
  // Keep the name first, try again — and facade that way gate the order consistent
  // (`bootstrap/src/custom-command-prompt.ts:31`). The judgment must be the same: facade The name of reserve
  // Return directly undefined, Not to start, so here is a reserve name"can be analyzed", It will be written in the text
  // `/compress …` be considered normal prompt submitted to the model — silence goes the wrong way, no errors.
  //
  // Intentionally uses reserved name check + load rather than resolveOrvletCustomCommandPrompt:
  // resolveOrvletCustomCommandPrompt performs shell expansions ('!'), which must not be executed
  // during read-only command validation.
  if (await isReservedSlashCommandName(deps, name)) return false;
  try {
    await loadCustomCommandForPrompt(deps, name);
    return true;
  } catch (error) {
    // only"There is no"Not solventable (with buildCustomCommandPrompt The same judgment. read failure,
    // frontmatter The illicit ones must continue to blur: considering them as unknown orders will be a word "Unknown command"
    // Discover the real cause of failure.
    if (error instanceof Error && customCommandNotFoundPattern.test(error.message)) {
      return false;
    }
    throw error;
  }
}

async function isReservedSlashCommandName(deps: RunDependencies, name: string): Promise<boolean> {
  if (deps.isReservedSlashCommandName) return deps.isReservedSlashCommandName(name);
  const bootstrap = await loadBootstrapModule();
  return bootstrap.isReservedOrvletSlashCommandName(name);
}

export async function runPromptCommandCenterCommand(
  ctx: RunContext,
  options: GlobalOptions,
  app: ModeCapableApp,
  prompt: string,
  mode: CliPermissionMode | undefined,
  traceId: string | undefined,
  abortSignal: AbortSignal,
  deps: RunDependencies,
): Promise<number> {
  const commandCenter = createCommandCenter({
    ...createTaskCommandDeps({ deps, interactive: false, currentSessionId: () => String(app.sessionId) }),
    getApp: async () => app as unknown as CommandCenterApp,
    newApp: async () => {
      await app.runtime.ensureSessionPersistedForExternalActivity("New task");
      return app as unknown as CommandCenterApp;
    },
    readWorkspaceDiff: (source, signal) =>
      readWorkspaceDiff((deps.cwd ?? process.cwd)(), source, signal),
    getMode: () => app.getMode?.() ?? mode ?? "build",
    listCustomCommands: () => listCustomCommandsForPrompt(deps),
    loadCustomCommand: (name) => loadCustomCommandForPrompt(deps, name),
    recordInputHistory: async (input, kind) => {
      await app.recordInputHistory?.(input, kind);
    },
    resumeApp: async () => app as unknown as CommandCenterApp,
    setMode: async (nextMode) => {
      if (app.setMode) {
        const result = await app.setMode(nextMode);
        return result.mode;
      }
      app.runtime.updateConfig({ mode: nextMode });
      return nextMode;
    },
  });
  const result = await commandCenter(prompt, {
    abortSignal,
  });
  const nextTraceId = result.traceId ?? traceId;
  if (result.selection) {
    ctx.stderr.write(
      `Error: ${result.response}\n${TARGET_SELECTION_UNAVAILABLE_ERROR}${nextTraceId ? ` (traceId: ${nextTraceId})` : ""}\n`,
    );
    return 1;
  }

  if (options.memoryBench) {
    await app.runtime.drainMemoryExtractions(null);
    abortSignal.throwIfAborted();
  }

  if (wantsJsonSummary(options)) {
    ctx.stdout.write(
      formatJson({
        sessionId: String(app.sessionId),
        ...(nextTraceId ? { traceId: nextTraceId } : {}),
        response: result.response,
      }),
    );
    return result.exitCode ?? 0;
  }

  ctx.stdout.write(`${result.response}\n`);
  return result.exitCode ?? 0;
}

export async function listCustomCommandsForPrompt(deps: RunDependencies) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.listCustomCommands) {
    return await deps.listCustomCommands({ env, logger: deps.logger, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.listOrvletCustomCommands({ env, logger: deps.logger, workingDirectory });
}

async function loadCustomCommandForPrompt(deps: RunDependencies, name: string) {
  const env = deps.env ?? process.env;
  const workingDirectory = (deps.cwd ?? process.cwd)();
  if (deps.loadCustomCommand) {
    return await deps.loadCustomCommand({ env, logger: deps.logger, name, workingDirectory });
  }
  const bootstrap = await loadBootstrapModule();
  return await bootstrap.loadOrvletCustomCommand({
    env,
    logger: deps.logger,
    name,
    workingDirectory,
  });
}
