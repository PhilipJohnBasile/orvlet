import { createTaskCommandDeps } from "./task-command-deps.js";
import { readWorkspaceDiff } from "./workspace-diff.js";
import { readCliConfigOverrides } from "./config-overrides.js";
import type { OrvletAppOptions } from "@orvlet/bootstrap";
import type { SessionEvent } from "@orvlet/contracts";
import { DEFAULT_LOCALE, type SupportedLocale } from "@orvlet/i18n";
import { SESSION_HANDOFF_TOKEN_ENV } from "@orvlet/shared/terminal-handoff";
import type { GlobalOptions } from "@orvlet/shared-types";
import type { TuiRequestPermission } from "@orvlet/tui";
import type { CommandCenterApp } from "./command-center.js";
import { createCommandCenter, parseSlashCommand } from "./command-center.js";
import { createCliHeadlessBrowserRuntime } from "./headless-browser.js";
import { resolveDisplayLocale } from "./locale.js";
// Reuse defensive runtime lookup: subscribeEvents is not part of the static
// App type. Duplicating lookup logic risks inconsistent fixes after a rename.
import { readRuntimeEventSubscriber } from "./runtime-event-subscriber.js";
import { DEFAULT_CLI_CLEANUP_TIMEOUT_MS, runCliCleanupWithTimeout } from "./shutdown.js";
import { attachTuiAppQueries, readTuiSessionMetadata } from "./tui-prompt-handler-queries.js";
import {
  createTuiWorkingDirectoryState,
  createTuiProcessRuntimeState,
  prepareTuiAppRuntime,
  resumeTuiAppAt,
} from "./tui-prompt-handler-runtime.js";
import { createTuiSessionEventRelay } from "./tui-session-event-relay.js";
import { resolveTuiPreferencesPath } from "./tui-preferences/file.js";

import type {
  CliModeState,
  CliPermissionMode,
  CliResumeRequest,
  CliRuntimeMode,
  ModeCapableApp,
  RunDependencies,
} from "./cli-types.js";
import {
  listCustomCommandsForTui,
  listSessionsForTui,
  listSkillsForTui,
  loadCustomCommandForTui,
} from "./tui-command-data.js";
import {
  currentCliMode,
  readTuiMode,
  TUI_TITLE_GENERATION_CONFIG,
  type TuiPromptHandler,
} from "./tui-command-state.js";
import { createTuiModelAvailabilityChecker } from "./tui-model-availability.js";
import { withTuiMetadata } from "./tui-submit-metadata.js";

export function createTuiSubmitPrompt(
  deps: RunDependencies,
  modeState: CliModeState,
  version: string,
  resumeRequest: CliResumeRequest = { continueSession: false },
  uiLocale?: GlobalOptions["locale"],
  uiDetectedLocale?: GlobalOptions["detectedLocale"],
  startupLocale: SupportedLocale = DEFAULT_LOCALE,
  toolDisallowlist?: readonly string[],
  forceMcs = false,
  browserUse?: GlobalOptions["browserUse"],
  browserExecutable?: GlobalOptions["browserExecutable"],
  terminalTitleSupported = false,
  configOverrides?: GlobalOptions["configOverrides"],
): TuiPromptHandler {
  let app: Awaited<ReturnType<NonNullable<RunDependencies["createOrvletApp"]>>> | undefined;
  const activeUiLocale = uiLocale;
  // Terminal handoff (specs/terminal-handoff.md): the token lets this TUI claim the task the desktop
  // handed over. It is removed from the environment so tools and child processes never see it.
  const handoff = takeSessionHandoffToken(deps.env ?? process.env, resumeRequest);
  // Process-level (handle) Provider Registry / endpoint Routing through App Replacement usage; see the runtime documentation.
  const processRuntime = createTuiProcessRuntimeState();
  let closeHandlerPromise: Promise<void> | undefined;
  const closePromises = new WeakMap<object, Promise<void>>();
  const browserRuntimes = new WeakMap<
    object,
    NonNullable<ReturnType<typeof createCliHeadlessBrowserRuntime>>
  >();
  let activeRequestPermission: TuiRequestPermission | undefined;
  const cleanupTimeoutMs = Math.max(
    1,
    Math.trunc(deps.shutdownCleanupTimeoutMs ?? DEFAULT_CLI_CLEANUP_TIMEOUT_MS),
  );
  const workingDirectoryState = createTuiWorkingDirectoryState((deps.cwd ?? process.cwd)(), deps);
  const permissionBroker: NonNullable<OrvletAppOptions["permissionBroker"]> = {
    requestPermission: async (request, requestOptions) => {
      const requestPermission = activeRequestPermission;
      if (!requestPermission) {
        return {
          decision: "deny",
          reason: `No interactive approval handler configured for ${request.toolName}`,
          resolvedAt: new Date(),
        };
      }

      return await requestPermission(request, requestOptions);
    },
  };

  const closeApp = async (targetApp = app): Promise<void> => {
    if (!targetApp) return;
    const closeKey = targetApp as object;
    let closePromise = closePromises.get(closeKey);
    if (!closePromise) {
      closePromise = (async () => {
        await runCliCleanupWithTimeout(async () => targetApp.close?.(), cleanupTimeoutMs);
        // App/session Should still be released when suspension is closed or failed CLI Started by yourself Chromium.
        await runCliCleanupWithTimeout(
          async () => browserRuntimes.get(closeKey)?.close(),
          cleanupTimeoutMs,
        );
      })();
      closePromises.set(closeKey, closePromise);
    }
    await closePromise;
  };

  // ── Trans-round permanent session session event Subscription──
  // per-turn of onEvent At the end of the cycle, the death is not received from the cycle incident ( dwf Progress, backward notification drives the cycle).
  const sessionEventRelay = createTuiSessionEventRelay({
    currentRuntime: () => (app as { runtime?: unknown } | undefined)?.runtime,
    readSubscriber: readRuntimeEventSubscriber,
  });

  const replaceApp = async (
    factory: () => Promise<Awaited<ReturnType<NonNullable<RunDependencies["createOrvletApp"]>>>>,
  ): Promise<CommandCenterApp> => {
    const previousApp = app;
    const nextApp = await factory();
    app = nextApp;
    if (previousApp && previousApp !== nextApp) {
      await closeApp(previousApp);
    }
    // Permanent subscription to change app Reply: Here is /new, /resume, /fork The only common receipt,
    // The consequence is the change session after TUI I can’t see any more events ( dwf Progress, notification of the drive cycle).
    sessionEventRelay.reattach();
    modeState.current = readTuiMode(app, currentCliMode(modeState));
    return app as unknown as CommandCenterApp;
  };

  const createApp = async (request: CliResumeRequest, directoryOverride?: string) => {
    if (closeHandlerPromise) throw new Error("TUI prompt handler is closed");
    const {
      appEnv,
      configuredDefaultModelSelection,
      createAppFactory,
      providerRegistryRuntime,
      sessionId,
      workingDirectory,
    } = await prepareTuiAppRuntime(workingDirectoryState.dependencies, request, processRuntime, directoryOverride);
    const browserRuntime = createCliHeadlessBrowserRuntime({ browserExecutable, browserUse }, deps);
    let createdApp: Awaited<ReturnType<NonNullable<RunDependencies["createOrvletApp"]>>>;
    try {
      createdApp = await createAppFactory({
        configOverrides: readCliConfigOverrides(configOverrides),
        browserControlPort: browserRuntime?.browserControlPort,
        env: appEnv,
        projectConfigPath: deps.projectConfigPath,
        providerRegistry: providerRegistryRuntime.runtime.registryService,
        configuredDefaultModelSelection,
        ...(providerRegistryRuntime.providerRuntimeHeadersPort
          ? {
              providerRuntimeHeadersPort: providerRegistryRuntime.providerRuntimeHeadersPort,
            }
          : {}),
        resume: sessionId !== undefined,
        runtimeConfig: {
          ...(modeState.override ? { mode: modeState.override } : {}),
          ...(toolDisallowlist ? { toolDisallowlist } : {}),
          ...(forceMcs ? { midConversationSystem: { mode: "force" as const } } : {}),
          modelStreaming: "on",
          // specs/composer-resume-session.md: a session started at the terminal is marked so the app
          // can list it under "Started from the CLI".
          sessionOrigin: "cli",
          titleGeneration: TUI_TITLE_GENERATION_CONFIG,
          workingDirectory,
        },
        permissionBroker,
        sessionId,
        ...(handoff && sessionId === handoff.sessionId
          ? { sessionHandoffToken: handoff.token }
          : {}),
        skipUserConfig: deps.skipUserConfig,
        uiDetectedLocale,
        uiLocale: activeUiLocale,
        userConfigPath: deps.userConfigPath,
        version,
      });
    } catch (error) {
      await runCliCleanupWithTimeout(async () => browserRuntime?.close(), cleanupTimeoutMs);
      throw error;
    }
    if (browserRuntime) browserRuntimes.set(createdApp as object, browserRuntime);
    // Initialization in waiting for the introduction of the old identity TUI It may be closed; it may be late App Cannot re-establish current session.
    if (closeHandlerPromise) {
      await closeApp(createdApp);
      throw new Error("TUI prompt handler is closed");
    }
    modeState.current = readTuiMode(createdApp, currentCliMode(modeState));
    return createdApp;
  };

  const getApp = async (): Promise<CommandCenterApp> => {
    app ??= await createApp(resumeRequest);
    modeState.current = readTuiMode(app, currentCliMode(modeState));
    return app as unknown as CommandCenterApp;
  };

  const resumeApp = async (sessionId?: string, directory?: string): Promise<CommandCenterApp> =>
    await resumeTuiAppAt({
      sessionId,
      workingDirectory: directory,
      currentWorkingDirectory: workingDirectoryState.current(),
      createApp,
      replaceApp,
      setWorkingDirectory: workingDirectoryState.set,
    });

  const newApp = async (title?: string): Promise<CommandCenterApp> => {
    return await replaceApp(
      async () => {
        const next = await createApp({
          continueSession: false,
        });
        try {
          await next.runtime.ensureSessionPersistedForExternalActivity("New task");
          if (title) await next.setCustomSessionTitle({ title });
          return next;
        } catch (error) {
          await closeApp(next);
          throw error;
        }
      },
    );
  };

  const setCliMode = async (nextMode: CliPermissionMode): Promise<CliRuntimeMode> => {
    modeState.override = nextMode;

    if (app) {
      const modeCapableApp = app as ModeCapableApp;
      if (modeCapableApp.setMode) {
        const result = await modeCapableApp.setMode(nextMode);
        modeState.current = readTuiMode(modeCapableApp, result.mode);
        return modeState.current;
      }

      modeCapableApp.runtime.updateConfig({ mode: nextMode });
    }

    modeState.current = app ? readTuiMode(app, nextMode) : nextMode;
    return modeState.current;
  };

  const commandCenter = createCommandCenter({
    ...createTaskCommandDeps({ deps: workingDirectoryState.dependencies, interactive: true, currentSessionId: () => app?.sessionId }),
    readWorkspaceDiff: (source, signal) =>
      readWorkspaceDiff(workingDirectoryState.current(), source, signal),
    forkApp: async (targetCheckpointId) => {
      const activeApp = await getApp();
      const result = await activeApp.forkFromCheckpoint?.({ targetCheckpointId });
      if (!result) {
        throw new Error("Forking is not available in this client.");
      }
      await replaceApp(
        async () =>
          await createApp({
            continueSession: false,
            resumeSessionId: result.forkedSessionId,
          }),
      );
      return {
        copiedMessageCount: result.copiedMessageCount,
        forkedSessionId: result.forkedSessionId,
        response: `${result.response}\nSwitched to forked session ${result.forkedSessionId}.`,
        restoredFileCount: result.restoredFileCount ?? result.restoredFiles?.length ?? 0,
      };
    },
    getApp,
    getMode: () => currentCliMode(modeState),
    getLocale: () =>
      app?.getLocale?.() ?? resolveDisplayLocale(activeUiLocale, uiDetectedLocale) ?? startupLocale,
    hasSelectableModels: createTuiModelAvailabilityChecker(getApp),
    listCustomCommands: () => listCustomCommandsForTui(workingDirectoryState.dependencies),
    listSessions: (listOptions) => listSessionsForTui(workingDirectoryState.dependencies, listOptions),
    tuiPreferencesPath: resolveTuiPreferencesPath(deps.env ?? process.env),
    ...(deps.userConfigPath ? { userConfigPath: deps.userConfigPath } : {}),
    tuiTerminalTitleSupported: terminalTitleSupported,
    listSkills: () => listSkillsForTui(workingDirectoryState.dependencies),

    loadCustomCommand: (name) => loadCustomCommandForTui(workingDirectoryState.dependencies, name),
    newApp,
    recordInputHistory: async (input, kind) => {
      await app?.recordInputHistory?.(input, kind);
    },
    resumeApp,
    saveDefaultModelSelection: async (selection) => {
      const runtime = await processRuntime.providerRegistryRuntimePromise;
      if (!runtime?.modelSelectionConfigRepository) {
        throw new Error("Default model configuration storage is unavailable.");
      }
      await runtime.modelSelectionConfigRepository.saveConfiguredDefault(selection);
    },

    setMode: setCliMode,
  });

  const submitPrompt: TuiPromptHandler = async (input, options) => {
    const previousRequestPermission = activeRequestPermission;
    activeRequestPermission = options.requestPermission;

    try {
      const result = await commandCenter(input, options);
      return app ? { ...result, ...(await readTuiSessionMetadata(await getApp())) } : result;
    } finally {
      activeRequestPermission = previousRequestPermission;
    }
  };

  submitPrompt.setMode = async (nextMode) => ({ mode: await setCliMode(nextMode) });

  submitPrompt.sendInput = async (input, options) => {
    const previousRequestPermission = activeRequestPermission;
    // busy-turn or resumed input can start a new turn through sendInput,
    // bypassing submitPrompt's scoped approval handler and leaving approvals invisible.
    activeRequestPermission = options?.requestPermission;

    try {
      // Model/effort changes configure subsequent requests, including during an active turn.
      const command = parseSlashCommand(typeof input === "string" ? input : input.text);
      if (command?.type === "known" && command.name === "tasks") {
        return { kind: "command_result", result: { exitCode: 1,
          response: "Manage tasks when the current turn is idle. Stop it from the owning terminal with /tasks stop." } };
      }
      if (command?.type === "known" && (command.name === "model" || command.name === "effort")) {
        return {
          kind: "command_result",
          result: await submitPrompt(input, {
            ...options,
            abortSignal: options?.abortSignal ?? new AbortController().signal,
          }),
        };
      }
      const activeApp = await getApp();
      if (activeApp.sendInput) {
        const result = await activeApp.sendInput(input, options);
        if (result.kind !== "started_turn") return result;
        return withTuiMetadata(result.result, activeApp, currentCliMode(modeState));
      }

      return withTuiMetadata(
        await activeApp.submitPrompt(input, options),
        activeApp,
        currentCliMode(modeState),
      );
    } finally {
      activeRequestPermission = previousRequestPermission;
    }
  };

  // A `!command` typed during a turn runs alongside it; approvals reach the running turn's
  // requester, which stays set until that turn ends (row 1852).
  submitPrompt.runShellDuringTurn = async (command, options) => {
    const activeApp = await getApp();
    const runtime = (activeApp as { runtime?: CommandCenterApp["runtime"] }).runtime;
    if (!runtime?.runShellCommandDuringTurn) {
      return { status: "not_run", reason: "Running a command alongside a turn is not available in this client." };
    }
    return runtime.runShellCommandDuringTurn(command, options);
  };

  attachTuiAppQueries(submitPrompt, getApp);

  submitPrompt.subscribeSessionEvents = (sink: (event: SessionEvent) => void) => {
    const unsubscribe = sessionEventRelay.addSink(sink);
    // app When it is not built, it will fall empty for the first time; when it is built again, it will be hanged again reattach It will not be repeated).
    void getApp().then(
      () => sessionEventRelay.reattach(),
      () => undefined,
    );
    return unsubscribe;
  };

  // Main session id: to TUI Do the session gates actor/Subsession Event Reservation sessionId Put in the same sink The collection).
  // Every time I read instead of cache: replaceApp Changed app I’ll change the session, cache id The whole text will be translated into foreign.
  submitPrompt.getMainSessionId = () => {
    const runtime = (app as { runtime?: { getSessionId?: () => string } } | undefined)?.runtime;
    const sessionId = runtime?.getSessionId?.();
    return typeof sessionId === "string" && sessionId.length > 0 ? sessionId : undefined;
  };

  submitPrompt.close = async () => {
    closeHandlerPromise ??= (async () => {
      await closeApp();
      const providerRegistryRuntime = await processRuntime.providerRegistryRuntimePromise;
      providerRegistryRuntime?.dispose();
    })();
    await closeHandlerPromise;
  };

  return submitPrompt;
}

/** Reads and removes the handoff token; it only applies to the task named by `--resume`. */
function takeSessionHandoffToken(
  env: NodeJS.ProcessEnv,
  resumeRequest: CliResumeRequest,
): { sessionId: string; token: string } | null {
  const token = env[SESSION_HANDOFF_TOKEN_ENV]?.trim();
  delete env[SESSION_HANDOFF_TOKEN_ENV];
  if (env !== process.env) delete process.env[SESSION_HANDOFF_TOKEN_ENV];
  if (!token || !resumeRequest.resumeSessionId) return null;
  return { sessionId: resumeRequest.resumeSessionId, token };
}
