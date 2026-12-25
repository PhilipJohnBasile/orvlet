import {
  createDenyPermissionBroker,
  formatJson,
  selectExecutionErrorMessage,
  type PresentationSurface,
} from "@orvlet/core";
import type { GlobalOptions, RunContext } from "@orvlet/shared-types";
import { loadBootstrapModule } from "./bootstrap-loader.js";
import { readCliConfigOverrides } from "./config-overrides.js";
import {
  buildManualSkillsPrompt,
  resolveSkillNames,
  formatSlashCommandHelp,
  parseSlashCommand,
} from "./command-center.js";
import { loadCliDotenv } from "./env.js";
import { createCliHeadlessBrowserRuntime } from "./headless-browser.js";
import {
  createHeadlessPermissionBroker,
  createHeadlessSessionObserver,
  readHeadlessRuntimeFacts,
  waitForHeadlessWorkflowSettle,
} from "./headless-workflow.js";

import type {
  CliPermissionMode,
  CliResumeRequest,
  ModeCapableApp,
  RunDependencies,
} from "./cli-types.js";
import { resolveResumeSession } from "./resume.js";
import { forkStoredSessionForHeadless } from "./exec-fork.js";
import type { HeadlessPromptHooks } from "./prompt-hooks.js";
import { inferAttachmentTypeFromPath } from "./prompt-attachments.js";
import { readRuntimeEventSubscriber } from "./runtime-event-subscriber.js";
import {
  DEFAULT_CLI_CLEANUP_TIMEOUT_MS,
  registerCliShutdownHandlers,
  runCliCleanupWithTimeout,
} from "./shutdown.js";
import { runSkillsCommand } from "./skills-command.js";
import {
  listCustomCommandsForPrompt,
  routesToPromptCommandCenter,
  runPromptCommandCenterCommand,
} from "./prompt-command-center.js";
import {
  formatHeadlessWorkspaceHookTrustJson,
  resolveHeadlessWorkspaceHookTrustDiagnostic,
  writeHeadlessWorkspaceHookTrustDiagnostic,
} from "./prompt-hook-trust-diagnostic.js";
import {
  summarizeProjection,
  summarizeUsage,
  wantsEventStream,
  wantsJsonSummary,
} from "./prompt-output-format.js";
import { RunCaps } from "./prompt-run-outcome.js";

const EMPTY_PROMPT_ERROR = "--prompt requires non-empty text.";
const MEMORY_BENCH_DISABLED_ERROR =
  "--memory-bench requires Project Memory to be enabled (features.memory=true and memory.use=true).";

export const runPrompt = async (
  ctx: RunContext,
  prompt: string,
  attachmentPaths: string[],
  options: GlobalOptions,
  deps: RunDependencies,
  version: string,
  mode?: CliPermissionMode,
  resumeRequest: CliResumeRequest = { continueSession: false },
  toolDisallowlist?: readonly string[],
  forceMcs = false,
  presentationSurface: PresentationSurface = "terminal",
  /** `--model <provider>/<model>` and `--agent-profile <id>` (specs/agent-profiles.md). */
  sessionChoices: { model?: string; agentProfile?: string } = {},
  hooks: HeadlessPromptHooks = {},
): Promise<number> => {
  if (prompt.trim().length === 0) {
    ctx.stderr.write(`${EMPTY_PROMPT_ERROR}\n`);
    return 1;
  }

  // A verbatim prompt is text, never a command (row 1863).
  const slashCommand = hooks.verbatim ? undefined : parseSlashCommand(prompt);
  if (
    slashCommand?.type === "known" &&
    slashCommand.name === "new" &&
    (resumeRequest.continueSession || resumeRequest.resumeSessionId)
  ) {
    ctx.stderr.write("/new creates a fresh session; omit --resume and --continue.\n");
    return 1;
  }
  if (slashCommand?.type === "known" && slashCommand.name === "help") {
    ctx.stdout.write(
      `${formatSlashCommandHelp(slashCommand.args, await listCustomCommandsForPrompt(deps))}\n`,
    );
    return 0;
  }
  if (slashCommand?.type === "known" && slashCommand.name === "skill" && !slashCommand.skillName) return await runSkillsCommand(ctx, options, deps, []);

  let skillNames: string[] | undefined;
  if (slashCommand?.type === "known" && slashCommand.name === "skill") {
    // `/skill a,b task` (specs/tui-v508-terminal-additions.md); names are not listed headless.
    const resolved = await resolveSkillNames(slashCommand.skillName, {});
    if ("refusal" in resolved) {
      ctx.stderr.write(`${resolved.refusal}\n`);
      return 1;
    }
    skillNames = resolved.names;
  }
  const runCaps = new RunCaps(hooks.caps ? await loadBootstrapModule() : undefined, hooks.caps);
  const runtimePrompt = `${runCaps.preamble()}${
    slashCommand?.type === "known" && slashCommand.name === "skill" && skillNames
      ? buildManualSkillsPrompt(skillNames, slashCommand.task)
      : prompt
  }${hooks.promptSuffix ?? ""}`;

  let traceId: string | undefined;
  let app:
    | Awaited<ReturnType<Awaited<ReturnType<typeof loadBootstrapModule>>["createOrvletApp"]>>
    | undefined;
  let closePromise: Promise<void> | undefined;
  let browserRuntime: ReturnType<typeof createCliHeadlessBrowserRuntime>;
  // Remove handle from the permanent subscription. The declaration is here
  // instead of try within, it is for the finally you can also take the word —
  // The early return ( command-center No way, no mistake, no one can be left stdout of sink.
  let detachEvents: (() => void) | undefined;
  const stopObservingEvents = () => {
    detachEvents?.();
    detachEvents = undefined;
  };
  let providerRegistryRuntime: Awaited<
    ReturnType<NonNullable<RunDependencies["startProcessProviderRegistryRuntime"]>>
  >;
  const abortController = new AbortController();
  const cleanupTimeoutMs = Math.max(
    1,
    Math.trunc(deps.shutdownCleanupTimeoutMs ?? DEFAULT_CLI_CLEANUP_TIMEOUT_MS),
  );
  const closeApp = async (): Promise<void> => {
    const targetApp = app;
    closePromise ??= (async () => {
      await runCliCleanupWithTimeout(async () => targetApp?.close?.(), cleanupTimeoutMs);
      // Browser process by CLI adapter to hold; App close Suspension or failure must also continue to be recycled Chromium.
      await runCliCleanupWithTimeout(async () => browserRuntime?.close(), cleanupTimeoutMs);
      providerRegistryRuntime?.dispose();
    })();
    await closePromise;
  };
  const unregisterShutdownHandlers = registerCliShutdownHandlers({
    abort: (signal) => abortController.abort(new Error(`CLI received ${signal}`)),
    cleanup: closeApp,
    cleanupTimeoutMs: deps.shutdownCleanupTimeoutMs,
    exitProcess: deps.exitProcess,
    process: deps.shutdownProcess,
  });
  try {
    const env = deps.env ?? process.env;
    const workingDirectory = (deps.cwd ?? process.cwd)();
    const dotenvResult = (deps.loadDotenv ?? loadCliDotenv)({
      cwd: workingDirectory,
      env,
    });

    if (dotenvResult.error) {
      throw new Error(`Failed to load environment file: ${dotenvResult.path}`, {
        cause: dotenvResult.error,
      });
    }

    let sessionId = await resolveResumeSession(resumeRequest, workingDirectory, env, deps);
    const bootstrapModule = deps.createOrvletApp ? undefined : await loadBootstrapModule();
    const createApp = deps.createOrvletApp ?? bootstrapModule?.createOrvletApp;
    if (!createApp) throw new Error("Orvlet app factory is unavailable.");
    const streamsEvents = wantsEventStream(options);
    let mapSessionEvent: NonNullable<RunDependencies["mapSessionEvent"]> | undefined;
    if (streamsEvents) {
      mapSessionEvent = deps.mapSessionEvent ?? bootstrapModule?.mapSessionEvent;
      if (!mapSessionEvent) {
        throw new Error("Event streaming is unavailable: the bootstrap module did not load.");
      }
    }
    const observer = createHeadlessSessionObserver({
      ...(mapSessionEvent ? { mapSessionEvent } : {}),
      options,
      stderr: ctx.stderr,
      stdout: ctx.stdout,
    });
    const appEnv = env;
    const startProviderRegistryRuntime =
      deps.startProcessProviderRegistryRuntime ??
      bootstrapModule?.startProcessProviderRegistryRuntime;
    if (!startProviderRegistryRuntime) {
      throw new Error("Provider Registry runtime is unavailable.");
    }
    providerRegistryRuntime = await startProviderRegistryRuntime(
      appEnv,
      // Restricted runs never import the old CLI user config (specs/headless-cli.md).
      deps.skipUserConfig || hooks.restricted
        ? {}
        : {
            standalone: (deps.userConfigPath ? { legacyCliUserConfigFilePath: deps.userConfigPath } : {}),
          },
    );
    browserRuntime = createCliHeadlessBrowserRuntime(options, deps);
    if (hooks.forkSessionId !== undefined) {
      // `exec --fork`: the run happens in a copy of the stored session; the source is not changed.
      sessionId = await forkStoredSessionForHeadless({
        createApp: (appOptions) => createApp(appOptions),
        env: appEnv,
        workingDirectory,
        version,
        providerRegistry: providerRegistryRuntime.runtime.registryService,
        configuredDefaultModelSelection: providerRegistryRuntime.configuredDefaultModelSelection,
        resolveSource: () => resolveResumeSession({ continueSession: false, resumeSessionId: hooks.forkSessionId }, workingDirectory, env, deps),
      });
    }
    const resuming = sessionId !== undefined;
    if (resuming && (sessionChoices.model || sessionChoices.agentProfile)) {
      throw new Error(
        "--model and --agent-profile apply to a new session and cannot be used with --resume or --continue.",
      );
    }
    const requestedModelSelection = sessionChoices.model
      ? requireBootstrapExport(bootstrapModule?.completeModelFlag, "completeModelFlag")(
          requireBootstrapExport(
            bootstrapModule?.parseAcpModelFlag,
            "parseAcpModelFlag",
          )(sessionChoices.model),
          providerRegistryRuntime.runtime.registryService,
        )
      : undefined;
    const mainAgentProfile = sessionChoices.agentProfile
      ? await requireBootstrapExport(
          bootstrapModule?.resolveRequestedAgentProfile,
          "resolveRequestedAgentProfile",
        )({
          id: sessionChoices.agentProfile,
          storageRoot: requireBootstrapExport(
            bootstrapModule?.resolveAgentProfileStorageRoot,
            "resolveAgentProfileStorageRoot",
          )(env, { skipUserConfig: hooks.restricted, skipProjectConfig: hooks.restricted }),
          workingDirectory,
        })
      : null;
    app = await createApp({
      configOverrides: readCliConfigOverrides(options.configOverrides),
      browserControlPort: browserRuntime?.browserControlPort,
      env: appEnv,
      // A headless run has nobody to answer approvals: everything that would ask is denied,
      // CreateWorkflow and AmendWorkflow included (specs/headless-cli.md, headless-workflow.ts).
      permissionBroker:
        hooks.permissionBroker ?? (hooks.restricted ? createDenyPermissionBroker() : createHeadlessPermissionBroker(mode)),
      ...(hooks.restricted ? { restricted: true } : {}),
      providerRegistry: providerRegistryRuntime.runtime.registryService,
      configuredDefaultModelSelection: providerRegistryRuntime.configuredDefaultModelSelection,
      ...(providerRegistryRuntime.providerRuntimeHeadersPort
        ? {
            providerRuntimeHeadersPort: providerRegistryRuntime.providerRuntimeHeadersPort,
          }
        : {}),
      resume: sessionId !== undefined,
      ...(mainAgentProfile ? { mainAgentProfile } : {}),
      runtimeConfig: {
        ...(mode ? { mode } : {}),
        ...(requestedModelSelection ? { modelSelection: requestedModelSelection } : {}),
        ...(toolDisallowlist ? { toolDisallowlist } : {}),
        ...(forceMcs ? { midConversationSystem: { mode: "force" as const } } : {}),
        ...(options.designOutline ? { designOutlinePath: options.designOutline } : {}),
        memory: { extractionEnabled: options.memoryBench === true },
        modelStreaming: "on",
        presentationSurface,
        // specs/composer-resume-session.md: a one-shot terminal prompt is a CLI-started session.
        sessionOrigin: "cli",
        ...(hooks.onModelStepToolBatch ? { onModelStepToolBatch: hooks.onModelStepToolBatch } : {}),
        workingDirectory,
      },
      sessionId,
      uiDetectedLocale: options.detectedLocale,
      uiLocale: options.locale,
      version,
    });
    // The exit signal may be received during the asynchronous identity import; existing cleanup I can’t get this App.
    // Individual release of late instances, prohibiting continuing submission, and not re-starting completed process level cleaning.
    if (abortController.signal.aborted) {
      const lateApp = app;
      app = undefined;
      await runCliCleanupWithTimeout(async () => lateApp.close?.(), cleanupTimeoutMs);
      throw abortController.signal.reason;
    }
    traceId = app.traceId;
    if (options.memoryBench && !app.runtime.isProjectMemoryEnabled()) {
      throw new Error(MEMORY_BENCH_DISABLED_ERROR);
    }

    // by**can be analyzed**Distributed, not in writing.
    //
    // The custom order is all done `type === "unknown"`, All of the past has come back early
    // command-center; The path itself submit Finished return, It is only normally hanging below prompt on the road
    // All three mechanisms were overcome — dwf a single writer who has a
    // permanent event subscription, `response` take the last
    // The result is `orvlet -p "/workflow ..."` After the first round, they leave and fly run The orphanage
    // becoming Interrupted. The order that can be analyzed into true customization must fall into normal prompt The route, submitted**The original**can be:
    // facade of customCommandPromptResolver The service will be opened ( $ARGUMENTS, skills: The previous word,`!`).
    // The name that can’t be deciphered remains command-center, Take it "Unknown command" Documentation; retain the name
    // (`/compress` The only one CLI analyzed to unknown while facade And the one who refuses to stay there,
    // Judgment and facade of gate Share a source, see isResolvableCustomCommand in prompt-command-center.ts.
    // `/expert`, `/goal` cannot go submitPrompt, The router is literally unchanged.
    if (!hooks.verbatim && slashCommand && (await routesToPromptCommandCenter(slashCommand, deps))) {
      return await runPromptCommandCenterCommand(
        ctx,
        options,
        app as ModeCapableApp,
        prompt,
        mode,
        traceId,
        abortController.signal,
        deps,
      );
    }

    // Single event observer sink: events are dispatched once and deduplicated by id
    // rather than duplicated across multiple sinks.
    //
    // Loading a bit intentionally command-center Branch**afterward**: `/expert`, `/goal` cannot go submitPrompt,
    // The past has never revealed the line of events, here hanging will add that path with the air NDJSON and yeah.
    const subscribeEvents = readRuntimeEventSubscriber(app.runtime);
    const observeEvent = runCaps.start((error) => abortController.abort(error), observer.observe);
    detachEvents = subscribeEvents?.({ onSessionEvent: observeEvent });
    const runtimeFacts = readHeadlessRuntimeFacts(app.runtime);
    const result = await app.submitPrompt(
      attachmentPaths.length > 0
        ? {
            text: runtimePrompt,
            attachments: attachmentPaths.map((path) => ({
              type: inferAttachmentTypeFromPath(path),
              path,
            })),
          }
        : runtimePrompt,
      {
        abortSignal: abortController.signal,
        ...(hooks.verbatim ? { verbatim: true } : {}),
        // The permanent subscription is no longer placed per-turn sink (See the one writer’s note above).
        ...(detachEvents ? {} : { onEvent: observeEvent }),
      },
    );
    // The wall-time cap measures this turn: no cap may fire after the turn ended, or a finished run
    // would report itself as interrupted (specs/skill-scenario-eval.md).
    runCaps.clear();
    // Synchronize and follow submitPrompt: This moment to the first await There is no event between them, so
    // "run In the cycle it is settled, the notification cycle is already running,” this situation will not miss its first event.
    observer.beginWaitPhase(result.turnId ? String(result.turnId) : undefined);
    traceId = result.traceId ?? traceId;
    // in flight workflow run The process cannot be removed from the orphanage. narrow trigger (visited dwf The Activity)+ Wide water
    // (runtime the two busy the facts) — the argument
    // waitForHeadlessWorkflowSettle of the note.
    if (observer.hasWorkflowActivity() && runtimeFacts) {
      await waitForHeadlessWorkflowSettle({
        runtime: runtimeFacts,
        signal: abortController.signal,
      });
    }
    // bench normal waiting must precede close; close will be cancelled Extraction, There is an independent cleaning time.
    if (options.memoryBench) {
      await app.runtime.drainMemoryExtractions(null);
      abortController.signal.throwIfAborted();
    }
    // After the result, there will never be any more events — stream-json of
    // result it is the end of flow.
    stopObservingEvents();
    // `response` take**The Last**A round text: The summary after the workflow settlement is the answer.
    // There is only one group waiting, so response ≡ result.response, Behavior is unchanged by bits.
    const turnResponses = [result.response, ...observer.waitPhaseTurnResponses()].filter(
      (text) => text.trim().length > 0,
    );
    const response = turnResponses.at(-1) ?? result.response;
    // Only get a number in more than one round — single rounds operate json
    // the output is therefore unchanged by byte.
    // intentionally in two places summary This condition is developed in place of sharing a variable: developing a common type
    // The variable will allow TS The key is optional (`turnResponses?: string[]`), while formatJson Only receiving JsonValue.
    const multiTurn = turnResponses.length > 1;
    // Why the run ended, as a field scripts can branch on (a closed set, row 1785).
    const terminalReason = runCaps.terminalReason(ctx, result.events, response, hooks.terminalReasonFor);
    const hookTrustDiagnostic = await resolveHeadlessWorkspaceHookTrustDiagnostic({
      bootstrapModule,
      deps,
      events: result.events,
      workingDirectory,
    });

    if (streamsEvents) {
      // Closing summary, on its own line and tagged so it can be told apart
      // from the events preceding it. Same fields as --json, so a caller that
      // already parses that keeps working.
      ctx.stdout.write(
        `${JSON.stringify({
          type: "result",
          sessionId: app.sessionId,
          traceId,
          ...(result.turnId ? { turnId: result.turnId } : {}),
          response,
          terminalReason,
          ...(multiTurn ? { turnResponses } : {}),
          usage: summarizeUsage(result.usage as Record<string, unknown> | undefined),
          eventCount: result.events.length,
          projection: summarizeProjection(result.projection),
        })}\n`,
      );
      return (await hooks.finalize?.(response)) ?? 0;
    }

    if (wantsJsonSummary(options)) {
      ctx.stdout.write(
        formatJson({
          sessionId: app.sessionId,
          traceId,
          ...(result.turnId ? { turnId: result.turnId } : {}),
          response,
          terminalReason,
          ...(multiTurn ? { turnResponses } : {}),
          usage: summarizeUsage(result.usage as Record<string, unknown> | undefined),
          eventCount: result.events.length,
          ...(hookTrustDiagnostic
            ? {
                workspaceHookTrust: formatHeadlessWorkspaceHookTrustJson(hookTrustDiagnostic),
              }
            : {}),
          projection: summarizeProjection(result.projection),
        }),
      );
      return (await hooks.finalize?.(response)) ?? 0;
    }

    if (hookTrustDiagnostic) writeHeadlessWorkspaceHookTrustDiagnostic(ctx, hookTrustDiagnostic);
    // The text of each round is printed according to the arrival order, so the last passage is naturally the summary after the settlement.
    // This is a single round with `${result.response}\n` The same by the same.
    ctx.stdout.write(`${turnResponses.join("\n\n")}\n`);
    return (await hooks.finalize?.(response)) ?? 0;
  } catch (error) {
    // A cap aborted the turn: the work done so far is kept, and the run ends with its reason.
    if (app && runCaps.stopped(ctx, options, app.sessionId, traceId)) return 0;
    const rawMessage = error instanceof Error ? error.message : String(error);
    // A failed turn is wrapped as "Turn execution failed"; print the root cause the turn recorded
    // (the turn.failed message the desktop shows) instead (specs/headless-cli.md, "Failure message").
    const message = selectExecutionErrorMessage(error, rawMessage) || rawMessage;
    ctx.stderr.write(`Error: ${message}${traceId ? ` (traceId: ${traceId})` : ""}\n`);
    // Machine-readable output also says why the run ended, so scripts branch on the field, not the message.
    runCaps.writeFailure(ctx, options, error, message, traceId);
    if (options.verbose) {
      if (error instanceof Error && error.cause) {
        ctx.stderr.write(`Cause: ${error.cause}\n`);
      }
      if (error instanceof Error && error.stack) {
        ctx.stderr.write(`${error.stack}\n`);
      }
    }
    return 1;
  } finally {
    runCaps.clear();
    stopObservingEvents();
    unregisterShutdownHandlers();
    await closeApp();
  }
};

function requireBootstrapExport<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`The bootstrap module does not provide ${name}.`);
  return value;
}

