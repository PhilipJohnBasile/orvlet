/* eslint-disable max-lines -- Runtime tool assembly keeps eligibility and registration for every built-in tool together. */
import { deniedActionRegistryFor } from "../denied-action-registry.js";
import { deferredToolRegistryFor } from "../deferred-tools.js";
import { createRuntimePipelineScratchpadTools } from "./pipeline-scratchpad.js";
import { isMainSessionTask, resolveRuntimeBrowserUseEnabled, runtimeLocalVisionPorts } from "./runtime-tool-eligibility.js";
import {
  createConfiguredHookRunner,
  createInMemoryHookRunner,
  createSessionMailboxHookRegistrations,
  getCurrentTraceContext,
  registerBuiltInTools,
  traceContextToLogContext,
} from "../deps.js";
import type { HookRunner, SessionId, ToolExecutor, TraceContext } from "../deps.js";
import { taskBudgetFor } from "../../subagent/delegation.js";
import { projectInterviewSequencePort } from "../../project-interview/runtime.js";
import { createSkillRunPort } from "../skill-effects.js";
import { createPolicyToolExecutor } from "./policy-tool-executor.js";
import { AGENT_DATA_TOOL_NAME, bindAgentDataPort, PLUGIN_MANAGER_TOOL_NAME, SUBMIT_OUTPUT_TOOL_NAME, supportsInteractiveTerminals, TOOL_SEARCH_TOOL_NAME, type AgentDataPort } from "@orvlet/contracts";
import { createRuntimeTurnOutputSubmitPort } from "../runOutput.js";
import { submitOutputToolEntry } from "../../tool/handlers/submit-output.js";
import { createToolSearchToolEntry } from "../../tool/handlers/tool-search.js";
import { registerRuntimeReadToolOutput, toolOutputIndexFor } from "./tool-output-index.js";
import { createPluginManagerToolEntry } from "../../tool/handlers/plugin-manager.js";
import { memoryToolEntries } from "../../tool/handlers/memory-tools.js";
import { contextRewindToolEntries } from "../../tool/handlers/context-rewind.js";
import { estimateRuntimeEntryTokens } from "./compact-selection.js";
import { createContextRewindPort } from "../methods/context-rewind.js";
import { getRuntimeDeferredTools, getRuntimeToolVectorCache } from "./tool-search.js";
import { canRunPrograms } from "../../tool/run-code/program-runner.js";
import { registerExtensionTools } from "../../extensions/tool-entry.js";
import { isExtensionToolName } from "../../extensions/types.js";
import { composeExtensionHookRunner } from "../../extensions/hook-runner.js";
import { withRuntimeMcpToolHooks } from "./mcp-tool-hook-port.js";
import type { AgentRuntimeInternal } from "../internal.js";
import type { AgentRuntimeDeps } from "../types.js";
import { resolveRuntimeEmbeddedSearchEnabled } from "../methods/embedded-search-branch.js";
import { getSessionShellSelectionFromConfig } from "../methods/session-shell-environment.js";
import { createRuntimeSessionModePort } from "../session-mode-port.js";
import { readRuntimePermissionMode } from "../execution-state.js";
import { fullAccessAttenuationOrigin, unattendedEffectiveMode } from "../unattended-mode-latch.js";
import { shouldSuppressSealedSubagentBashNotification } from "../../runtime-task/notification-policy.js";
import {
  resolveBuiltInToolAllowlist,
  resolveRuntimeDisallowedTools,
  resolveRuntimeDynamicWorkflowToolsIncluded,
} from "./tool-allowlist.js";
import { isStaleBranchRuntimeTaskEvent } from "../methods/runtime-command-generation.js";
import { resolveEnabledProjectMemoryRoot } from "./project-memory.js";
import { resolveRuntimeTaskScratchDirectory, withTaskAttachmentExemption, withTaskScratchExemption } from "./task-scratch.js";
import { externalDirectoryExemptions } from "../../tool/executor/external-directory-permission.js";
import { createAskAdvisorPort } from "../advisor.js";
import { createTeamElectionProbePort } from "../team-election-probe.js";
import { agentDataToolEntry, resolveAgentDataKey } from "../../tool/handlers/agent-data.js";
import { createToolCallReviewPort } from "../tool-call-review.js";
import { mcpBackgroundCallsFor } from "../../tool/mcp-background-calls.js";

const DEFAULT_SUBAGENT_BACKGROUND_BASH_MAX_MS = 3_600_000;
const EMPTY_RUNTIME_HOOK_CONFIG = {
  enabled: false,
  events: {},
  maxOutputBytes: 32_768,
  timeoutMs: 60_000,
} as const;

export function initializeRuntimeTooling(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
  sessionId: SessionId,
): { executor: ToolExecutor; hookRunner?: HookRunner } {
  registerRuntimeBuiltInTools(runtime, deps);
  registerRuntimeExtensionTools(runtime, deps);
  // Extension event handlers run after the configured hooks (specs/extensions.md); main sessions only.
  const hookRunner = composeExtensionHookRunner(
    createRuntimeHookRunner(runtime, deps, sessionId),
    deps.extensionPort && isMainSessionTask(runtime) ? deps.extensionPort.eventHandlers() : [],
  );
  return {
    executor: deps.toolExecutor ?? createRuntimeToolExecutor(runtime, deps, hookRunner),
    hookRunner,
  };
}

function registerRuntimeBuiltInTools(runtime: AgentRuntimeInternal, deps: AgentRuntimeDeps): void {
  const nodeReplEnabled = runtime.config.runtimeFeatures?.nodeRepl === true;
  const browserUseEnabled = resolveRuntimeBrowserUseEnabled(runtime, deps);
  registerBuiltInTools(runtime.registry, {
    bashTimeoutPolicy: runtime.config.bashTimeoutPolicy,
    includeSkill: Boolean(runtime.skillPort),
    includeAgent: Boolean(runtime.subagentPort),
    includeSendMessage: runtime.subagentPort?.sendMessage !== undefined,
    includeRespondToCoordinator:
      runtime.config.taskType === "subagent_child" && Boolean(deps.coordinatorResponsePort),
    // submit_result is injected only when the workflow actor's workflowSubmitPort is registered in the session. The port exists as a door,
    // and is unrelated to taskType: the workflow actor is workflow_child, and runtimeScope is currently "main".
    includeSubmitResult: Boolean(deps.workflowSubmitPort),
    // mono child agent: the typed door is still the port.
    ...(deps.workflowSubmitSchema === undefined
      ? {}
      : { submitResultSchema: deps.workflowSubmitSchema }),
    // escalate and submit_result share the same door for the same reason: the port's presence (not registration) is opt-in: the actor most likely to hit the wall is the one whose author has not labeled it.)
    includeEscalate: Boolean(deps.workflowEscalatePort),
    includeWorkflow: Boolean(deps.workflowPort),
    includeAutomation: Boolean(deps.automationPort) && runtime.config.taskType !== "subagent_child",
    // SearchSessions exists only where a Host task index answers it (specs/session-search.md).
    includeSessionSearch: Boolean(deps.sessionSearchPort),
    // ReviewCommentResolve exists only where the owning Host keeps review comments (specs/review-feedback.md).
    includeReviewCommentResolve: Boolean(deps.reviewCommentResolvePort),
    includeUserTerminal: Boolean(deps.userTerminalPort),
    // KnowledgeSearch exists only where a Host answers it (specs/knowledge-collections.md).
    includeKnowledgeSearch: Boolean(deps.knowledgeSearchPort),
    // CodeMap exists only where a Host answers it (specs/code-map.md).
    // ExportGoogleWorkspace: only where a Host answers it, never in a subagent child (specs/google-docs-slides-export.md).
    // CreateMotion / EditMotion / ReadMotion: main tasks of a Host that holds motion documents.
    includeMotion: Boolean(deps.motionPort) && isMainSessionTask(runtime),
    includeCodeMap: Boolean(deps.codeMapPort), includeEngineBuild: Boolean(deps.engineBuildPort) && runtime.config.taskType !== "subagent_child", includeGoogleWorkspaceExport: Boolean(deps.googleWorkspacePort) && runtime.config.taskType !== "subagent_child", includeGoogleWorkspaceEdit: Boolean(deps.googleWorkspacePort?.edit) && runtime.config.taskType !== "subagent_child",
    // GenerateImage: a Host engine port and an image model chosen (specs/orvlet-engine-images.md).
    includeGenerateImage: Boolean(deps.imageGenerationPort) && runtime.config.imageGeneration?.enabled === true,
    // GenerateMedia: a Host that owns media jobs with engine routes (specs/media-creation-jobs.md).
    includeGenerateMedia: Boolean(deps.mediaGenerationPort) && runtime.config.mediaGeneration?.enabled === true,
    // AskAdvisor is registered for main sessions; getTools offers it only while an advisor is set
    // (specs/advisor-model.md).
    includeAskAdvisor: isMainSessionTask(runtime),
    includeModelCouncil: Boolean(deps.modelCouncilPort) && isMainSessionTask(runtime) && runtime.config.presentationSurface === "orvlet_desktop",
    includeAsyncQuestions: Boolean(deps.suggestedTaskPort) && isMainSessionTask(runtime) && runtime.config.presentationSurface === "orvlet_desktop",
    // Answer cards render only on the desktop surface (specs/intelligent-answers.md).
    includeAnswerCard: isMainSessionTask(runtime) && runtime.config.presentationSurface === "orvlet_desktop",
    // Chapters are shown by the Host's clients, only for the task the user is looking at
    // (specs/session-chapters.md). The Host-provided task port marks a protocol-host session.
    includeSessionChapters: Boolean(deps.suggestedTaskPort) && isMainSessionTask(runtime),
    // Suggestions need a Host that stores them with this task (specs/suggested-tasks.md).
    includeSuggestedTasks: Boolean(deps.suggestedTaskPort) && isMainSessionTask(runtime),
    // App control needs the Host that runs this task; main tasks only (specs/app-control-tools.md).
    includeAppControl: Boolean(deps.appControlPort) && isMainSessionTask(runtime),
        // The port's presence represents exposure permission; subagent sessions and automation are not exposed under the same rules.
        // Dynamic workflow gate:
    // There is no judgment on the port — in any CLI the ten-tool port is full; the gray area is the Host's decision.
    // The value is received from tool-allowlist.ts; the same argument is shared with the branch to update that entry point.
    includeDynamicWorkflow: resolveRuntimeDynamicWorkflowToolsIncluded(runtime.config),
    // browserControlPort is only a host capability; do not implicitly expose the privileged node_repl.
    // node_repl/browser-use are prevented from launching by Orvlet's bundled browser-use plugins and runtimeFeatures control.
    includeNodeRepl: nodeReplEnabled,
    // RunCode starts a contained Node process; not in the single-file CLI (specs/programmatic-tool-calling.md).
    includeRunCode: canRunPrograms(),
    // A phone-local conversation never drives a browser (row 1706).
    includeBrowserUse: browserUseEnabled && runtime.config.phoneControl?.localOnly !== true,
    // Computer Use: Host preference + host port, main sessions only (specs/computer-use.md).
    ...(resolveRuntimeComputerUseEnabled(runtime, deps)
      ? {
          computerUse: {
            allowedApps: [...(runtime.config.computerUse?.allowedApps ?? [])],
            readOnlyApps: [...(runtime.config.computerUse?.readOnlyApps ?? [])],
            deniedApps: [...(runtime.config.computerUse?.deniedApps ?? [])],
          },
        }
      : {}),
    embeddedSearchEnabled: resolveRuntimeEmbeddedSearchEnabled(runtime),
    ...(deps.lspPort ? { lsp: deps.lspPort } : {}),
    // Format after edits (specs/auto-format.md).
    ...(deps.formatterPort ? { formatter: deps.formatterPort } : {}),
    // ast_grep / ast_edit when the native engine loaded (specs/patch-and-structural-edit-tools.md).
    ...(deps.structuralSearchPort ? { structuralSearch: deps.structuralSearchPort } : {}),
    // Interactive terminals: the execution port owns PTY sessions (specs/interactive-terminals.md).
    includeInteractiveTerminals:
      process.platform !== "win32" && supportsInteractiveTerminals(deps.executionPort),
    // Debug: offered only when an adapter was detected, main sessions only (specs/debugging.md).
    ...(deps.debugPort && isMainSessionTask(runtime) ? { debug: deps.debugPort } : {}),
    // Device tools: offered for detected simulator/emulator tools, main sessions only (specs/device-tools.md).
    ...(deps.mobileDevicePort && isMainSessionTask(runtime) ? { mobileDevices: deps.mobileDevicePort } : {}),
    // PhoneControl: an active Allow this chat grant of a main task (row 1706).
    ...(deps.phoneControlPort && runtime.config.phoneControl?.grant && isMainSessionTask(runtime)
      ? { phoneControl: runtime.config.phoneControl.grant }
      : {}),
    // RemoteExec: runner environments the user registered (specs/remote-exec-environments.md).
    ...(deps.remoteExecPort ? { remoteExec: deps.remoteExecPort } : {}),
    // SandboxEnv: environments the user approved for tasks (specs/portable-sandbox-environments.md).
    ...(deps.sandboxEnvPort ? { sandboxEnv: deps.sandboxEnvPort } : {}),
    // AccountRead / AccountWrite: the project's connected accounts through the owning Local Host,
    // main tasks of local workspaces only (specs/account-connectors.md). AccountWrite is offered
    // only when an account offers a write.
    ...(deps.accountConnectorPort && isMainSessionTask(runtime) && !deps.isRemoteWorkspace?.() && runtime.config.accountConnectors?.length
      ? { accountConnector: { accounts: () => runtime.config.accountConnectors ?? [], read: deps.accountConnectorPort.read, write: deps.accountConnectorPort.write } }
      : {}),
    agentProfiles: runtime.config.subagents?.profiles,
    ...(runtime.config.subagents?.disabledBuiltInAgents
      ? { disabledBuiltInAgents: runtime.config.subagents.disabledBuiltInAgents }
      : {}),
    allowedTools: resolveBuiltInToolAllowlist(runtime.config),
    // workflow_child is structurally prohibited (CreateWorkflow/SaveWorkflow) because alwaysAsk can hang invisibly;
    // ResumeWorkflowRun is unconfirmed, but remains in the helper because `child` must not be re-enrolled again.
    // For the R and turn class lists, see the root note in tool-allowlist.ts.
    disallowedTools: resolveRuntimeDisallowedTools(runtime.config),
  });
  // Session scratchpad uses root ownership; conversation rewind remains main-task only.
  for (const entry of [...createRuntimePipelineScratchpadTools(runtime), ...(isMainSessionTask(runtime) ? contextRewindToolEntries : [])]) {
    if (runtime.registry.has(entry.metadata.name)) continue;
    if (!isToolAllowedByConfig(entry.metadata.name, runtime.config.toolAllowlist, runtime.config.toolDisallowlist)) continue;
    runtime.registry.register(entry);
  }
  // Memory tools: main tasks with project memory; the folder is resolved per call (specs/agent-memory.md).
  if (isMainSessionTask(runtime) && runtime.config.memory?.enabled === true && runtime.config.memory.use !== false) {
    for (const entry of memoryToolEntries) {
      if (runtime.registry.has(entry.metadata.name)) continue;
      if (!isToolAllowedByConfig(entry.metadata.name, runtime.config.toolAllowlist, runtime.config.toolDisallowlist)) continue;
      runtime.registry.register(entry);
    }
  }
  // AgentData: custom agents with a private database (specs/agent-data.md).
  if (
    deps.agentDataStore &&
    resolveAgentDataKey(runtime.config, runtime.workspaceRoot) &&
    !runtime.registry.has(AGENT_DATA_TOOL_NAME) &&
    isToolAllowedByConfig(AGENT_DATA_TOOL_NAME, runtime.config.toolAllowlist, runtime.config.toolDisallowlist)
  ) {
    runtime.registry.register(agentDataToolEntry);
  }
  // PluginManager: main tasks where the host manages plugins (specs/plugin-manager-tool.md).
  if (
    deps.pluginManagerPort &&
    isMainSessionTask(runtime) &&
    !runtime.registry.has(PLUGIN_MANAGER_TOOL_NAME) &&
    isToolAllowedByConfig(PLUGIN_MANAGER_TOOL_NAME, runtime.config.toolAllowlist, runtime.config.toolDisallowlist)
  ) {
    runtime.registry.register(createPluginManagerToolEntry(deps.pluginManagerPort));
  }
  // ToolSearch is offered only while tool search is active for the step (config.ts getTools).
  if (!runtime.registry.has(TOOL_SEARCH_TOOL_NAME)) {
    runtime.registry.register(createToolSearchToolEntry(() => getRuntimeDeferredTools(runtime), () => getRuntimeToolVectorCache(runtime)));
  }
  // submit_output is registered unless explicitly disallowed and offered per turn only when outputSchema is set (specs/typed-turn-outputs.md).
  const disallowedRuntimeTools = resolveRuntimeDisallowedTools(runtime.config);
  if (!runtime.registry.has(SUBMIT_OUTPUT_TOOL_NAME) && !disallowedRuntimeTools?.includes(SUBMIT_OUTPUT_TOOL_NAME)) {
    runtime.registry.register(submitOutputToolEntry);
  }
  // Exact original of a reduced large tool output, by its hash (specs/local-model-agent-aids.md).
  registerRuntimeReadToolOutput(runtime);
}

/** Extension tools are registered once, at runtime creation, for main sessions (specs/extensions.md). */
export function registerRuntimeExtensionTools(runtime: AgentRuntimeInternal, deps: AgentRuntimeDeps): void {
  if (!deps.extensionPort || !isMainSessionTask(runtime)) return;
  // A profile may keep extension tools away from the task (specs/dots.md, dot-research).
  if (runtime.config.agentProfile?.extensionTools === false) return;
  // Extension (plugin) tools are not offered to a phone-local conversation (row 1706).
  if (runtime.config.phoneControl?.localOnly) return;
  const registered = registerExtensionTools(runtime.registry, deps.extensionPort.tools(), {
    allowedTools: runtime.config.toolAllowlist,
    disallowedTools: runtime.config.toolDisallowlist,
  });
  if (registered.length > 0) runtime.cachedTools = null;
}

/**
 * Brings the registered extension tools in line with the extensions enabled now (specs/skill-catalog-idle-refresh.md,
 * row 2082): tools of a disabled extension are withheld (unregistered), tools of one switched back on are registered
 * again exactly as the extension defined them. Returns the model names that were withheld and restored.
 */
export async function refreshRuntimeExtensionToolsAtIdle(
  runtime: AgentRuntimeInternal,
): Promise<{ withheld: string[]; restored: string[] }> {
  const none = { withheld: [] as string[], restored: [] as string[] };
  const port = runtime.extensionPort;
  if (!port?.refresh || !isMainSessionTask(runtime)) return none;
  if (runtime.config.agentProfile?.extensionTools === false || runtime.config.phoneControl?.localOnly) return none;
  await port.refresh();
  const desired = new Set(port.tools().map((definition) => definition.modelName));
  const withheld: string[] = [];
  for (const name of runtime.registry.list()) {
    if (isExtensionToolName(name) && !desired.has(name)) {
      runtime.registry.unregister(name);
      withheld.push(name);
    }
  }
  const restored = registerExtensionTools(runtime.registry, port.tools(), {
    allowedTools: runtime.config.toolAllowlist,
    disallowedTools: runtime.config.toolDisallowlist,
  });
  if (withheld.length > 0 || restored.length > 0) runtime.cachedTools = null;
  return { withheld: withheld.sort(), restored: restored.sort() };
}

function withPhoneLocalHooksOff(runtime: AgentRuntimeInternal, inner: HookRunner): HookRunner {
  const off = () => runtime.config.phoneControl?.localOnly === true;
  return {
    run: (input, options) => (off() ? Promise.resolve({ additionalContexts: [] }) : inner.run(input, options)),
    // Watchers and display hooks ask which matchers exist; a phone-local conversation has none.
    ...(inner.matchersFor ? { matchersFor: (event) => (off() ? [] : inner.matchersFor!(event)) } : {}),
  };
}

function createRuntimeHookRunner(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
  sessionId: SessionId,
): HookRunner | undefined {
  let hookRunner =
    deps.hookRunner ??
    ((runtime.config.hooks?.enabled || runtime.config.hooks?.managed || deps.workspaceHookSnapshot) &&
    deps.executionPort
      ? createConfiguredHookRunner({
          config: runtime.config.hooks ?? EMPTY_RUNTIME_HOOK_CONFIG,
          emitEvent: async (event) => {
            await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
          },
          executionPort: deps.executionPort,
          getWorkingDirectory: () => runtime.workingDirectory,
          getWorkspaceScope: () => ({
            workspaceRoot: runtime.workspaceRoot,
            ...(runtime.config.workspaceIdentity?.toString().trim()
              ? { workspaceIdentity: runtime.config.workspaceIdentity.toString().trim() }
              : {}),
          }),
          logger: runtime.logger,
          workspaceHookAdmission: deps.workspaceHookAdmission,
          workspaceHookSnapshot: deps.workspaceHookSnapshot,
        })
      : undefined);
  // The user's MCP tool hooks (specs/hooks.md); a test-supplied runner is left as it is.
  if (!deps.hookRunner) {
    hookRunner = withRuntimeMcpToolHooks(runtime, hookRunner, async (event) => {
      await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
    });
  }

  if (deps.sdkHooks?.length) {
    // The program's own hooks join the configured ones; they never replace or outrank their trust rules.
    hookRunner ??= createInMemoryHookRunner({
      emitEvent: async (event) => {
        if (isStaleBranchRuntimeTaskEvent(runtime, event)) return;
        await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
      },
      logger: runtime.logger,
    });
    if ("register" in hookRunner && typeof hookRunner.register === "function") {
      for (const hook of deps.sdkHooks) hookRunner.register(hook);
    }
  }
  // A phone-local conversation runs no configured, plugin or MCP tool hooks: nothing of the
  // conversation reaches a hook command, observer or webhook (row 1706). Checked at every run, so a
  // grant made while the runtime is open applies at once.
  if (hookRunner && !deps.hookRunner) hookRunner = withPhoneLocalHooksOff(runtime, hookRunner);

  if (!deps.sessionMailboxPort) {
    return hookRunner;
  }

  hookRunner ??= createInMemoryHookRunner({
    emitEvent: async (event) => {
      if (isStaleBranchRuntimeTaskEvent(runtime, event)) return;
      await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
    },
    logger: runtime.logger,
  });
  for (const hook of createSessionMailboxHookRegistrations({
    enqueuePendingInput: async (input, traceContext) => {
      const result = await runtime.steerTurn({
        delivery: "guide",
        expectedTurnId: traceContext.turnId,
        input,
        traceContext,
      });
      if (result.kind === "rejected") {
        runtime.logger?.warn("Session mailbox input was not queued", {
          ...traceContextToLogContext(traceContext),
          event: "session.mailbox.queue_rejected",
          module: "core.runtime",
          reason: result.reason,
          status: "completed",
        });
      }
    },
    mailbox: deps.sessionMailboxPort,
    sessionId,
  })) {
    if ("register" in hookRunner && typeof hookRunner.register === "function") {
      hookRunner.register(hook);
    }
  }
  return hookRunner;
}

function createRuntimeToolExecutor(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
  hookRunner: HookRunner | undefined,
): ToolExecutor {
  const browserUseEnabled = resolveRuntimeBrowserUseEnabled(runtime, deps);
  // The shared factory attaches the shell policy review (specs/approval-reviewer.md).
  return createPolicyToolExecutor(runtime, {
    agentTelemetry: runtime.agentTelemetry.port,
    agentTelemetryActorKind: runtime.agentTelemetry.actorKind,
    registry: runtime.registry,
    permissionService: runtime.permissionService,
    permissionBroker: runtime.permissionBroker,
    emitEvent: async (event) => {
      await runtime.appendEvent(event, getCurrentTraceContext() ?? runtime.rootTraceContext);
    },
    enqueueBackgroundTaskNotification: (notification) => {
      runtime.enqueueBackgroundTaskNotification(notification);
    },
    shouldEnqueueBackgroundTaskNotification: (input) =>
      shouldEnqueueRuntimeBackgroundTaskNotification(runtime, input),
    logger: runtime.logger,
    backgroundTaskControlPort: {
      stopBackgroundTask: runtime.stopBackgroundTask.bind(runtime),
    },
    executionPort: deps.executionPort,
    browserControlPort: browserUseEnabled ? deps.browserControlPort : undefined,
    ...runtimeLocalVisionPorts(runtime, deps, resolveRuntimeComputerUseEnabled(runtime, deps)),
    // Phone control (row 1706): the tool's Host port and the phone-local ReadSessionContext check.
    ...(deps.phoneControlPort ? { phoneControlPort: deps.phoneControlPort } : {}),
    browserDocumentationRoot: browserUseEnabled
      ? runtime.config.runtimeFeatures?.browserDocumentationRoot
      : undefined,
    fileSystemPort: deps.fileSystemPort,
    httpClientPort: deps.httpClientPort,
    imageProcessorPort: deps.imageProcessorPort,
    // This port was missed when the combination deleted the old model connection; Read Page rendering and whole-PDF page number checking still depend on host injection.
    pdfDocumentPort: deps.pdfDocumentPort,
    videoAnalysisAvailable: deps.videoProcessorPort !== undefined,
    embeddedSearchBackend: runtime.config.embeddedSearchBackend,
    nativeSearchEnhancementsEnabled: runtime.config.nativeSearchEnhancementsEnabled,
    skillPort: deps.skillPort,
    subagentPort: runtime.subagentPort,
    taskCaps: taskBudgetFor(runtime),
    skillRunPort: createSkillRunPort(runtime, deps),
    toolSequencePort: projectInterviewSequencePort(runtime),
    coordinatorResponsePort: deps.coordinatorResponsePort,
    workflowSubmitPort: deps.workflowSubmitPort,
    turnOutputSubmitPort: createRuntimeTurnOutputSubmitPort(runtime),
    workflowEscalatePort: deps.workflowEscalatePort,
    artifactStore: deps.artifactStore,
    toolOutputIndex: toolOutputIndexFor(runtime),
    automationPort: deps.automationPort,
    sessionSearchPort: deps.sessionSearchPort,
    reviewCommentResolvePort: deps.reviewCommentResolvePort,
    userTerminalPort: deps.userTerminalPort,
    knowledgeSearchPort: deps.knowledgeSearchPort,
    githubReferencePort: deps.githubReferencePort, googleWorkspacePort: deps.googleWorkspacePort,
    codeMapPort: deps.codeMapPort,
    engineBuildPort: deps.engineBuildPort,
    motionPort: deps.motionPort,
    imageGenerationPort: deps.imageGenerationPort,
    mediaGenerationPort: deps.mediaGenerationPort,
    ...(isMainSessionTask(runtime) ? { askAdvisorPort: createAskAdvisorPort(runtime) } : {}),
    ...(isMainSessionTask(runtime) ? { teamElectionProbePort: createTeamElectionProbePort(runtime) } : {}),
    ...(isMainSessionTask(runtime) ? { toolCallReviewPort: createToolCallReviewPort(runtime) } : {}),
    // The user's denials may be retried once (specs/denied-action-retry.md); main tasks only.
    ...(isMainSessionTask(runtime) ? { deniedActions: deniedActionRegistryFor(runtime) } : {}),
    // A hook's `defer` stops a headless or SDK run at the call (specs/sdk-host-control.md, row 1828).
    ...(isMainSessionTask(runtime) && runtime.config.deferToolDecisions === true ? { deferredTools: deferredToolRegistryFor(runtime) } : {}),
    // Opt-in ECLoop + Termination-Lag ledger (specs/evidence-conditioned-execution.md); absent when off.
    ...(runtime.evidenceLedger ? { evidenceLedger: runtime.evidenceLedger } : {}),
    // Send now (Join) moves this task's running commands to the background (specs/queued-prompts.md).
    ...(isMainSessionTask(runtime) ? { getBackgroundSignal: () => runtime.getSendNowJoinSignal() } : {}),
    ...(isMainSessionTask(runtime) ? { mcpBackgroundCalls: mcpBackgroundCallsFor(runtime) } : {}),
    ...(isMainSessionTask(runtime) && runtime.config.mcp?.autoBackgroundMs !== undefined
      ? { mcpAutoBackgroundMs: runtime.config.mcp.autoBackgroundMs }
      : {}),
    ...(isMainSessionTask(runtime) ? { contextRewindPort: createContextRewindPort(runtime) } : {}),
    contextUsagePort: {
      usedTokens: () => estimateRuntimeEntryTokens(runtime.messageHistory.borrowReadOnlyRuntimeEntries()),
    },
    webSearchBackendPort: deps.webSearchBackendPort,
    webSearchPreference: runtime.config.webSearch,
    ...(runtime.config.promptInjection
      ? { promptInjectionOnDetection: runtime.config.promptInjection.onDetection }
      : {}),
    ...(runtime.config.gitAgentPolicy ? { gitAgentPolicy: runtime.config.gitAgentPolicy } : {}),
    suggestedTaskPort: deps.suggestedTaskPort,
    appControlPort: deps.appControlPort,
    ...(isMainSessionTask(runtime) ? { modelCouncilPort: deps.modelCouncilPort } : {}),
    htmlPreviewPort: deps.htmlPreviewPort,
    sessionStore: deps.sessionStore,
    sessionModePort: createRuntimeSessionModePort(runtime),
    workflowPort: deps.workflowPort,
    dynamicWorkflowRunPort: deps.dynamicWorkflowRunPort,
    dynamicWorkflowSnippetPort: deps.dynamicWorkflowSnippetPort,
    modelCatalogPort: deps.modelCatalogPort,
    runtimeTaskRegistry: runtime.runtimeTaskRegistry,
    readFileState: runtime.readFileState,
    subagentBackgroundBashMaxMs:
      runtime.config.taskType === "subagent_child"
        ? normalizeSubagentBackgroundBashMaxMs(runtime.config.subagents?.backgroundBashMaxMs)
        : undefined,
    getBashShellSelection: () => getSessionShellSelectionFromConfig(runtime.config),
    hookRunner,
    ...runtimeAgentDataPort(runtime, deps),
    getWorkingDirectory: () => runtime.workingDirectory,
    setWorkingDirectory: runtime.setWorkingDirectory.bind(runtime),
    getWorkspaceRoot: () => runtime.workspaceRoot,
    workspaceIdentity: runtime.config.workspaceIdentity?.toString(),
    ...((runtime.config.teamWorkspaceIdentity ?? runtime.config.workspaceIdentity?.toString().trim())
      ? { teamWorkspaceIdentity: String(runtime.config.teamWorkspaceIdentity ?? runtime.config.workspaceIdentity) }
      : {}),
    remoteSessionId: runtime.config.remoteSessionId,
    clientMode: runtime.config.clientMode,
    deliveryKind: runtime.config.deliveryKind,
    getMemoryRoot: () =>
      deps.memoryRoot ?? resolveEnabledProjectMemoryRoot(runtime.config, runtime.workspaceRoot),
    // File tools may write in the task's scratch folder without asking (specs/task-scratch.md).
    externalDirectoryExemptions: withTaskAttachmentExemption(
      withTaskScratchExemption(externalDirectoryExemptions(), () =>
        resolveRuntimeTaskScratchDirectory(runtime),
      ),
      // Pasted and attached files of this task only (row 2772).
      () => deps.artifactStore?.mediaAttachmentDirectories?.(String(runtime.sessionId)) ?? [],
    ),
    runtimeScope: runtime.config.taskType === "subagent_child" ? "subagent" : "main",
    ...(fullAccessAttenuationOrigin(runtime, "subagent") === undefined ? { attendedSubagent: true } : {}),
    // Web content is untrusted data in workflow actors (specs/dynamic-workflows.md).
    ...(runtime.config.taskType === "workflow_child" ||
    runtime.config.taskType === "nested_workflow_child"
      ? { markUntrustedWebContent: true }
      : {}),
    permissionTimeoutMs: runtime.config.permissionTimeoutMs,
    ...(runtime.config.startedFromDispatch === true ? { startedFromDispatch: true } : {}),
    sessionId: runtime.sessionId,
    traceContext: runtime.rootTraceContext,
    // No Full access in an unattended turn (row #3453): its tool calls are evaluated in Ask.
    getMode: () => unattendedEffectiveMode(runtime, readRuntimePermissionMode(runtime)),
    maxConcurrency: runtime.config.toolConcurrency?.maxConcurrency,
  });
}

function resolveRuntimeComputerUseEnabled(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): boolean {
  return (
    runtime.config.computerUse?.enabled === true &&
    deps.computerUsePort !== undefined &&
    runtime.config.taskType !== "subagent_child" &&
    runtime.config.taskType !== "workflow_child" &&
    runtime.config.taskType !== "nested_workflow_child"
  );
}

function isToolAllowedByConfig(
  name: string,
  allowed: readonly string[] | undefined,
  disallowed: readonly string[] | undefined,
): boolean {
  if (disallowed?.includes(name)) return false;
  return !allowed || allowed.length === 0 || allowed.includes(name);
}

function runtimeAgentDataPort(
  runtime: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): { agentDataPort?: AgentDataPort } {
  const key = resolveAgentDataKey(runtime.config, runtime.workspaceRoot);
  return deps.agentDataStore && key ? { agentDataPort: bindAgentDataPort(deps.agentDataStore, key) } : {};
}

function shouldEnqueueRuntimeBackgroundTaskNotification(
  runtime: AgentRuntimeInternal,
  input: {
    status: string;
    taskId: string;
    toolName: string;
    traceContext: TraceContext;
  },
): boolean {
  if (runtime.shuttingDown) {
    runtime.logger?.info?.("Suppressed background task notification during runtime shutdown", {
      ...traceContextToLogContext(input.traceContext),
      event: "runtime.background_task_notification.shutdown_suppressed",
      module: "core.runtime",
      taskId: input.taskId,
      taskStatus: input.status,
      toolName: input.toolName,
    });
    return false;
  }
  const registryTask = runtime.runtimeTaskRegistry.get(input.taskId);
  if (
    !shouldSuppressSealedSubagentBashNotification({
      isSubagentChildRuntime: runtime.config.taskType === "subagent_child",
      notificationSealed: runtime.backgroundTaskNotificationsSealed,
      registryTask,
      toolName: input.toolName,
    })
  ) {
    return true;
  }
  runtime.logger?.info?.("Suppressed sealed subagent background Bash notification", {
    ...traceContextToLogContext(input.traceContext),
    event: "runtime.background_task_notification.suppressed",
    module: "core.runtime",
    reason: runtime.backgroundTaskNotificationSealReason,
    taskId: input.taskId,
    taskStatus: input.status,
    toolName: input.toolName,
  });
  return false;
}

function normalizeSubagentBackgroundBashMaxMs(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    return DEFAULT_SUBAGENT_BACKGROUND_BASH_MAX_MS;
  }
  return Math.trunc(value);
}
