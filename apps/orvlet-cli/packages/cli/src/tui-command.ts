import { createCliVoice } from "./voice/cli-voice.js";
import { resolveOrvletRuntimeEnv } from "@orvlet/shared";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import type { CliPermissionMode, CliResumeRequest, RunDependencies } from "./cli-types.js";
import { createNodeClipboardImageReader } from "./clipboard-image.js";
import { createNodeClipboardTextWriter } from "./clipboard-text.js";
import { createNodeClipboardTextReader } from "./clipboard-text-reader.js";
import { listSlashCommandSuggestions } from "./command-center.js";
import { registerCliShutdownHandlers } from "./shutdown.js";
import { listCustomCommandsForTui, loadInitialTuiSessionMetadata } from "./tui-command-data.js";
import { createCliModeState, currentCliMode } from "./tui-command-state.js";
import { createTuiSubmitPrompt } from "./tui-prompt-handler.js";
import { createMacosNotificationPoster } from "./tui-macos-notification.js";
import { detectProgramStatusSupport } from "./program-status-detect.js";
import { createTuiMarkdownRasterizer } from "./tui-markdown-rasterizer.js";
import type { MarkdownGraphicsSettings } from "./tui-markdown-raster-launch.js";
import { loadTuiRuntime } from "./tui-runtime-loader.js";
import { resolveTuiStartupLocale } from "./tui-startup-locale.js";
import { createTuiStatusScriptSession } from "./tui-status-script.js";
import { createTuiTerminalTitleSession } from "./tui-terminal-title.js";
import { resolveWorkspaceGitBranch, resolveWorkspaceGitStatus } from "./tui-workspace-git.js";
import { createWorkspacePathSuggestionProvider } from "./tui-workspace-paths.js";
import { readTuiPreferences, resolveTuiPreferencesPath, updateTuiPreferences } from "./tui-preferences/file.js";
import { resolveTuiPetPreference } from "./tui-preferences/pet-sprite-file.js";
import { createExternalEditor } from "./tui-external-editor.js";

export const runTuiCommand = async (
  ctx: RunContext,
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
  mode?: CliPermissionMode,
  resumeRequest?: CliResumeRequest,
  toolDisallowlist?: readonly string[],
  forceMcs = false,
): Promise<number> => {
  try {
    const modeState = createCliModeState(mode);
    const tuiRuntime = deps.runTui ? undefined : await loadTuiRuntime();
    // specs/tui-v508-terminal-additions.md: --screen-reader or the saved preference starts the linear
    // front end with the same options; it never enters the alternate screen.
    const savedPreferences = await readTuiPreferences(resolveTuiPreferencesPath(deps.env ?? process.env));
    const screenReader =
      options.screenReader === true ||
      (savedPreferences.status === "ok" && savedPreferences.preferences.screenReader === true);
    // specs/tui-retro-look.md: --look wins for this run; otherwise the saved look (default retro).
    const look = options.look ?? (savedPreferences.status === "ok" ? savedPreferences.preferences.look : undefined);
    const runTui = screenReader
      ? (deps.runScreenReaderTui ?? (tuiRuntime ?? (await loadTuiRuntime())).runScreenReaderTui)
      : (deps.runTui ?? tuiRuntime!.runTui);
    const workspaceDirectory = (deps.cwd ?? process.cwd)();
    const env = deps.env ?? process.env;
    // Native banners for the `macos` notification method; undefined off macOS (specs/tui.md).
    const postMacosNotification = deps.postMacosNotification ?? createMacosNotificationPoster();
    // One existing preference read, shared with startup and the lazy graphics adapter.
    const preferencesRead = Promise.resolve(savedPreferences);
    const markdownRasterizer = tuiRuntime && ctx.stdin.isTTY && ctx.stdout.isTTY
      ? createTuiMarkdownRasterizer({
          contract: tuiRuntime,
          assetManifestUrl: tuiRuntime.getTuiMarkdownRasterAssetManifestUrl(),
          settings: preferencesRead.then((read) => (read.status === "ok"
            ? read.raw.markdownGraphics ?? { mode: "auto" } : { mode: "auto" }) as MarkdownGraphicsSettings),
          env,
        }) : undefined;
    const developerMode = resolveOrvletRuntimeEnv(env) === "development";
    const startupLocale = resolveTuiStartupLocale({
      deps,
      options,
      workingDirectory: workspaceDirectory,
    });
    const terminalTitle = createTuiTerminalTitleSession(ctx.stdout, env);
    const statusScript = createTuiStatusScriptSession({ cwd: workspaceDirectory, env });
    const promptHandler = createTuiSubmitPrompt(
      deps,
      modeState,
      version,
      resumeRequest,
      options.locale,
      options.detectedLocale,
      startupLocale,
      toolDisallowlist,
      forceMcs,
      options.browserUse,
      options.browserExecutable,
      terminalTitle.supported,
      options.configOverrides,
    );
    // Voice input through the Orvlet app's voice helper (specs/cli-voice.md); off until /voice on.
    const voice = createCliVoice({ env });
    const cleanup = async () => {
      try {
        // A local Whisper dictation's private Orvlet Engine ends with the CLI.
        await voice.dispose().catch(() => undefined);
        terminalTitle.dispose();
        await statusScript.dispose();
      } finally {
        try { await markdownRasterizer?.dispose(); }
        finally { await promptHandler.close?.(); }
      }
    };
    const unregisterShutdownHandlers = registerCliShutdownHandlers({
      cleanup,
      cleanupTimeoutMs: deps.shutdownCleanupTimeoutMs,
      exitProcess: deps.exitProcess,
      process: deps.shutdownProcess,
    });
    // OSC 7501 program status (specs/program-status-osc7501.md): decided once, before the TUI owns stdin.
    // Screen-reader mode writes plain lines only, so it never sends the terminal query.
    const programStatusReports = screenReader
      ? false
      : deps.runTui
      ? env.ORVLET_PROGRAM_STATUS?.trim() === "1"
      : await detectProgramStatusSupport({ stdin: ctx.stdin, stdout: ctx.stdout, env }).catch(() => false);
    try {
      return await runTui({
        programStatusReports,
        loadGitStatus: (request, signal) =>
          (deps.resolveWorkspaceGitStatus ?? resolveWorkspaceGitStatus)({ workspaceDirectory, pullRequest: request.pullRequest, signal }),
        markdownRasterizer,
        loadStartupOptions: async () => {
          const [metadata, customCommands, workspaceGitBranch, preferences, pet] = await Promise.all([
            loadInitialTuiSessionMetadata(promptHandler),
            listCustomCommandsForTui(deps).catch(() => undefined),
            (deps.resolveWorkspaceGitBranch ?? resolveWorkspaceGitBranch)({
              workspaceDirectory,
            }).catch(() => undefined),
            // specs/tui.md: an invalid file is reported and the defaults are used.
            preferencesRead,
            // A custom pet's sprite file is read and validated here; the TUI never reads it.
            preferencesRead.then((read) => resolveTuiPetPreference(read.status === "ok" ? read.preferences.pet : undefined)),
          ]);
          const problems = [
            ...(preferences.status === "invalid" ? [preferences.problem] : []),
            ...(pet.problem ? [pet.problem] : []),
          ];
          return {
            markdownRasterizer: preferences.status === "ok"
              && (preferences.raw.markdownGraphics as MarkdownGraphicsSettings | undefined)?.mode === "off"
              ? undefined : markdownRasterizer,
            initialMode: currentCliMode(modeState),
            initialModel: metadata.model,
            initialThoughtLevel: metadata.thoughtLevel,
            modelSetupRequired: metadata.modelSetupRequired,
            locale: metadata.locale ?? startupLocale,
            theme: metadata.theme ?? "auto",
            modelOptions: metadata.modelOptions,
            effortOptions: metadata.effortOptions,
            slashCommands: listSlashCommandSuggestions(customCommands),
            workspaceGitBranch,
            ...(preferences.status === "ok"
              ? { preferences: { ...preferences.preferences, ...(pet.pet ? { pet: pet.pet } : {}), ...(look ? { look } : {}) } }
              : {}),
            ...(problems.length > 0 ? { preferenceProblems: problems } : {}),
          };
        },
        terminalEnv: {
          ...(env.TERM ? { TERM: env.TERM } : {}),
          ...(env.COLORTERM ? { COLORTERM: env.COLORTERM } : {}),
          ...(env.NO_COLOR ? { NO_COLOR: env.NO_COLOR } : {}),
          ...(env.ORVLET_TUI_COLORS ? { ORVLET_TUI_COLORS: env.ORVLET_TUI_COLORS } : {}),
          ...(env.TERM_PROGRAM ? { TERM_PROGRAM: env.TERM_PROGRAM } : {}),
          ...(env.TMUX ? { TMUX: env.TMUX } : {}),
          ...(env.STY ? { STY: env.STY } : {}),
          ...(env.SSH_CONNECTION ? { SSH_CONNECTION: env.SSH_CONNECTION } : {}),
          ...(env.SSH_TTY ? { SSH_TTY: env.SSH_TTY } : {}),
          ...(env.KITTY_WINDOW_ID ? { KITTY_WINDOW_ID: env.KITTY_WINDOW_ID } : {}),
        },
        ...(postMacosNotification ? { postMacosNotification } : {}),
        // Kept warnings survive a restart; writes go through the same tui.json the CLI owns.
        saveWarnings: (state) => {
          void updateTuiPreferences(resolveTuiPreferencesPath(env), { warnings: state }).catch(() => undefined);
        },
        locale: startupLocale,
        developerMode,
        version,
        workspaceDirectory,
        noColor: options.noColor,
        ...(look ? { look } : {}),
        readClipboardImage: deps.readClipboardImage ?? createNodeClipboardImageReader(),
        listModelOptions: promptHandler.listModelOptions,
        voice,
        listWorkspacePathSuggestions: createWorkspacePathSuggestionProvider({
          workspaceDirectory,
        }),
        listMcpServers: promptHandler.listMcpServers,
        addMcpServer: async (argv) => {
          // `/mcp-add` (specs/headless-cli.md): the same command and the same checks as `orvlet mcp add`.
          const { runMcpConfigCommand } = await import("./mcp-config/command.js");
          const out: string[] = [];
          const sink = { write: (text: string) => (out.push(String(text)), true) } as unknown as NodeJS.WritableStream;
          const code = await runMcpConfigCommand({ argv, stdout: sink, stderr: sink, env, cwd: workspaceDirectory, version });
          return { ok: code === 0, message: out.join("").trim() || (code === 0 ? "MCP server added." : "MCP server not added.") };
        },
        readSubagents: promptHandler.readSubagents,
        readSubagentTranscript: promptHandler.readSubagentTranscript,
        listWorkflowRuns: promptHandler.listWorkflowRuns,
        replayWorkflowRuns: promptHandler.replayWorkflowRuns,
        getMainSessionId: promptHandler.getMainSessionId,
        writeClipboardText:
          deps.writeClipboardText ?? createNodeClipboardTextWriter({ stdout: ctx.stdout }),
        readClipboardText: deps.readClipboardText ?? createNodeClipboardTextReader(),
        stderr: ctx.stderr,
        stdin: ctx.stdin,
        stdout: ctx.stdout,
        setTerminalTitle: terminalTitle.update,
        runStatusLineScript: statusScript.run,
        recallPreviousInput: promptHandler.recallPreviousInput,
        searchInputHistory: promptHandler.searchInputHistory,
        sendInput: promptHandler.sendInput,
        editDraftExternally: createExternalEditor({ env: deps.env ?? process.env }),
        runShellDuringTurn: promptHandler.runShellDuringTurn,
        setMode: promptHandler.setMode,
        submitPrompt: promptHandler,
        subscribeSessionEvents: promptHandler.subscribeSessionEvents,
      });
    } finally {
      unregisterShutdownHandlers();
      await cleanup();
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    ctx.stderr.write(`Error: ${message}\n`);
    if (options.verbose && error instanceof Error && error.stack) {
      ctx.stderr.write(`${error.stack}\n`);
    }
    return 1;
  }
};
