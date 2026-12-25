/* eslint-disable max-lines -- subagent runtime wiring bundles the child runtime, tool pool, Authority, MCP, and activity watchdog; these parts need to be split out separately. */
import { childRuntimeParentOrigin } from "../unattended-mode-latch.js";
import { assertTaskAiBudgetAllowsNewWork } from "../task-ai-budget.js";
import { getBrowserSiteActivity } from "../../permission/browser-site-activity.js";
import { agentDataKeyForProfile, agentDataProjectIdentity } from "../../tool/handlers/agent-data.js";
import { join } from "node:path";
import { resolveForkSeed } from "./fork-seed.js";
import { prepareIsolatedSubagentWorkspace } from "../../subagent/isolation.js";
import { resolveUsableRoleSelection } from "../helpers/model-role.js";
import { RESPOND_TO_COORDINATOR_TOOL_NAME } from "@orvlet/contracts";
import type { SubagentRunOptions } from "@orvlet/contracts";
import {
  defaultScheduler,
  PermissionService,
  defaultPermissionConfig,
  buildExploreAllowedTools,
  buildExploreAgentPrompt,
  createExploreSubagentPort,
  createCoreError,
  CoreErrorType,
} from "../deps.js";
import type {
  ExploreSubagentRuntimeRequest,
  McpConnectionSnapshot,
  McpPort,
  Model,
  ModelSelection,
  SkillContent,
  SkillLoadOutcome,
  SkillOperationOptions,
  SkillPort,
  SubagentPort,
  TraceContext,
} from "../deps.js";
import { AgentRuntime } from "../agent-runtime.js";
import { applyAgentAutoCompactThreshold } from "../../compact/policy.js";
import type { AgentRuntimeInternal } from "../internal.js";
import { cloneModelSelection } from "../model-selection.js";
import { resolveSubagentSelection } from "../helpers/subagent-selection.js";
import type { AgentRuntimeDeps } from "../types.js";
import { toMcpToolName } from "../../mcp/index.js";
import { createBorrowedSubagentMcpAccess } from "../../subagent/borrowed-mcp-port.js";
import {
  profileBuiltInServers,
  resolveProfileMcpServerScope,
  scopeMcpConnectionSnapshot,
} from "../../mcp/profile-server-scope.js";
import { applyProfileEffort, requestedSubagentEffort } from "../../subagent/effort.js";
import { mayStartSubagents, resolveSubagentMaxDepth, taskBudgetFor } from "../../subagent/delegation.js";
import { createSubagentMessageSink } from "../../subagent/message-steering.js";
import {
  extractRequiredMcpServerNames,
  matchesRequiredMcpServer,
} from "../../subagent/mcp-config.js";
import { mirrorSubagentToolEvent } from "../../subagent/tool-event-mirror.js";
import { isBuiltInExploreAgentProfile } from "../../subagent/profile.js";
import { readSubagentEnvCap } from "@orvlet/shared/subagent-limits";
import { withSubagentLimits } from "../../subagent/limits.js";
import { isBuiltInForkAgentProfile } from "../../subagent/fork-profile.js";
import { constrainChildToolListsToParent } from "../../agent-profile/main-agent-profile.js";
import { toolStepBudgetForChild } from "../tool-step-budget.js";
import {
  buildSubagentChildDisallowRules,
  filterSubagentChildToolNames,
} from "../../subagent/tool-policy.js";
import { isSubagentDispatchToolName } from "../../tool/compat.js";
import { resolveEmbeddedSearchBranchCapability } from "../../embedded-search/capability.js";
import { getSessionShellEnvironment } from "./session-shell-environment.js";
import { deriveChildClientPorts } from "../helpers/child-client-ports.js";
import { createCoordinatorResponsePort } from "../../subagent/coordinator-response.js";
import { isStaleBranchRuntimeTaskEvent } from "./runtime-command-generation.js";
import { loadPersistentAgentMemory } from "../../subagent/persistent-memory.js";
import { admitSubagentLocalModelMemory } from "./local-model-memory.js";
import { createSubagentCircuitGuard } from "../../subagent/circuit-guard.js";

/** The `subagents` config of a subagent's runtime (specs/subagent-delegation-controls.md). */
export function childSubagentsConfig(
  runtime: { config: AgentRuntimeInternal["config"] },
): NonNullable<AgentRuntimeInternal["config"]["subagents"]> {
  const parent = runtime.config.subagents;
  const depth = (parent?.nestingDepth ?? 0) + 1;
  const maxDepth = resolveSubagentMaxDepth(parent?.maxDepth);
  const nest = parent?.enabled !== false && mayStartSubagents(depth, maxDepth);
  return {
    backgroundBashMaxMs: parent?.backgroundBashMaxMs,
    ...(parent?.backgroundStall ? { backgroundStall: parent.backgroundStall } : {}),
    ...(parent?.circuitBreaker ? { circuitBreaker: parent.circuitBreaker } : {}),
    enabled: nest,
    ...(nest
      ? {
          maxDepth,
          nestingDepth: depth,
          budget: taskBudgetFor(runtime),
          ...(parent?.delegation ? { delegation: parent.delegation } : {}),
          ...(parent?.effort ? { effort: parent.effort } : {}),
          ...(parent?.profiles ? { profiles: parent.profiles } : {}),
          ...(parent?.builtInModelSelectionOverrides ? { builtInModelSelectionOverrides: parent.builtInModelSelectionOverrides } : {}),
          ...(parent?.disabledBuiltInAgents ? { disabledBuiltInAgents: parent.disabledBuiltInAgents } : {}),
          ...(parent?.maxTurns ? { maxTurns: parent.maxTurns } : {}),
          ...(parent?.outputRootDir ? { outputRootDir: parent.outputRootDir } : {}),
        }
      : { nestingDepth: depth, budget: taskBudgetFor(runtime) }),
  };
}

/** Temporary-chat children remain ephemeral with the temporary parent (specs/temporary-chat.md). */
export function inheritSubagentEphemeralState(parentEphemeral: boolean | undefined): boolean {
  return parentEphemeral === true;
}

export function createDefaultSubagentPort(
  this: AgentRuntimeInternal,
  deps: AgentRuntimeDeps,
): SubagentPort | undefined {
  if (this.config.subagents?.enabled === false) {
    return undefined;
  }
  // Subagents turned off in Settings before this task started: the Agent tool is not offered (specs/subagent-limits.md).
  if (this.config.subagentLimits?.offAtStart === true) {
    return undefined;
  }

  const nestingDepth = this.config.subagents?.nestingDepth ?? 0;
  taskBudgetFor(this).setRefusalListener((refusal) => {
    this.logger?.info("Subagent runaway cap reached", {
      event: "subagent.cap.reached",
      module: "core.subagent",
      cap: refusal.kind,
      limit: refusal.limit,
    });
  });
  const port = createExploreSubagentPort({
    budget: taskBudgetFor(this),
    nestingDepth,
    logger: this.logger,
    inactivityTimeoutMs: this.config.subagents?.inactivityTimeoutMs,
    autoBackgroundMs: this.config.subagents?.autoBackgroundMs,
    ...(this.config.subagents?.backgroundStall ? { backgroundStall: this.config.subagents.backgroundStall } : {}),
    outputRootDir: this.config.subagents?.outputRootDir,
    profiles: this.config.subagents?.profiles,
    builtInModelSelectionOverrides: this.config.subagents?.builtInModelSelectionOverrides,
    ...(this.config.subagents?.disabledBuiltInAgents ? { disabledBuiltInAgents: this.config.subagents.disabledBuiltInAgents } : {}),
    // The task's own templates only (specs/prompt-templates.md), as for its system prompt.
    ...(this.config.promptTemplates?.subagent_general_purpose?.trim() && !this.config.workflowActor && !this.config.systemPrompt
      ? { generalPurposeSystemPrompt: this.config.promptTemplates.subagent_general_purpose }
      : {}),
    runtimeTaskRegistry: this.runtimeTaskRegistry,
    emitParentEvent: async (event, traceContext) => {
      if (isStaleBranchRuntimeTaskEvent(this, event)) return;
      await this.appendEvent(event, traceContext);
    },
    enqueueParentTaskNotification: (notification) => {
      this.enqueueBackgroundTaskNotification({
        originMeta: notification.originMeta,
        ...(notification.stallCheck ? { stallCheck: notification.stallCheck } : {}),
        taskId: notification.taskId,
        text: notification.text,
        traceContext: notification.traceContext,
      });
      return undefined;
    },
    getAllowedTools: () => {
      return buildExploreAllowedTools({
        embeddedSearchEnabled: resolveSubagentEmbeddedSearchEnabled(),
      });
    },
    runExploreAgent: async (request, rawOptions) => {
      // Runaway circuit breaker (specs/subagent-limits.md, row 3410): the child's own events feed one breaker per run; a trip
      // aborts the child's turn through the same signal a user stop uses, which stops its running commands.
      const circuitAbort = new AbortController();
      const circuitGuard = createSubagentCircuitGuard({
        ...(this.config.subagents?.circuitBreaker ? { limits: this.config.subagents.circuitBreaker } : {}),
        onTrip: (trip) => {
          this.logger?.warn("Subagent circuit breaker tripped", { event: "subagent.circuit_breaker_tripped", agentId: request.agentId, reason: trip.reason, turns: trip.turns, tokens: trip.tokens });
          circuitAbort.abort(new Error(trip.message));
        },
      });
      const options: typeof rawOptions = {
        ...rawOptions,
        signal: rawOptions?.signal === undefined ? circuitAbort.signal : AbortSignal.any([rawOptions.signal, circuitAbort.signal]),
      };
      request.reportActivity?.();
      // A child is new work: the task's budget across every AI and child applies to it too (row 3231).
      await assertTaskAiBudgetAllowsNewWork(this, "subagent", request.traceContext);
      const builtInExplore = isBuiltInExploreAgentProfile(request.profile);
      const agentsMdInstructions =
        request.profile.injectAgentsMd !== false
          ? this.contextSourceSnapshot?.userInstructions
          : undefined;
      // A subagent that names no model runs on the subagent role default when one is set and usable.
      // The built-in fork always runs on the parent's model: another one would start fresh.
      const roleSelection =
        request.profile.modelSelection || options?.modelOverride || isBuiltInForkAgentProfile(request.profile)
          ? undefined
          : resolveUsableRoleSelection(this, "subagent", deps.resolveEffectiveModelSelection);
      const { selection: profileChildSelection, hasConcreteModel } = resolveSubagentSelection({
        profileSelection: request.profile.modelSelection ?? roleSelection,
        parentSelection: this.getSessionModelSelection(),
        overrideSelection: options?.modelOverride?.selection,
        resolveSelection: deps.resolveEffectiveModelSelection,
      });
      const modelOverride = options?.modelOverride;
      const inheritedModel = !modelOverride && !hasConcreteModel ? options?.model : undefined;
      // Core Server override takes priority over the persistence profile inherited from the parent model, but is still only standard selection.
      const baseChildSelection = inheritedModel
        ? modelSelectionFromActiveModel(inheritedModel)
        : profileChildSelection;
      // The profile's `effort` applies when the child's model offers that level.
      const requestedEffort = requestedSubagentEffort(this.config.subagents?.effort, request.profile.effort);
      const effort = applyProfileEffort(baseChildSelection, requestedEffort, this.modelCatalogPort?.listModels());
      if (requestedEffort && !effort.applied) {
        this.logger?.info("Subagent effort not applied", {
          event: "subagent.effort.not_applied",
          module: "core.subagent",
          agentType: request.agentType,
          reason: effort.reason,
        });
      }
      const childSelection = effort.selection;
      const embeddedSearchEnabled = resolveSubagentEmbeddedSearchEnabled();
      const baseChildEnvInfo = this.contextSourceSnapshot?.envInfo ??
        this.config.envInfo ?? {
          cwd: request.workingDirectory,
          platform: "unknown",
          shell: "unknown",
          osVersion: "unknown",
          nodeVersion: "unknown",
        };
      const shellEnvironment = getSessionShellEnvironment(this);
      const bashShellSelection = shellEnvironment?.selection;
      const childEnvInfo = {
        ...baseChildEnvInfo,
        ...(shellEnvironment ? { shell: shellEnvironment.promptShell } : {}),
      };
      const baseAgentPrompt =
        builtInExplore && request.systemPrompt?.trim() === ""
          ? buildExploreAgentPrompt({ embeddedSearchEnabled })
          : request.systemPrompt?.trim();
      const persistentMemory = await loadPersistentAgentMemory({
        fileSystemPort: deps.fileSystemPort,
        logger: this.logger,
        memory: this.config.memory,
        profile: request.profile,
        traceContext: request.traceContext,
        workspaceRoot: request.workspaceRoot,
      });
      // Empty agent prompt has not a word; the first hard `\n\n` is the missing boundary.
      // The missing persistent Memory is only an unlucky combination of the original block; the left-border builder adds it to the unified one.
      const agentPrompt = [baseAgentPrompt, persistentMemory?.prompt]
        .filter((part): part is string => typeof part === "string" && part.length > 0)
        .join("\n\n");
      const childRuntimeEnvInfo = {
        ...childEnvInfo,

        cwd: request.workingDirectory,
      };
      const childMcpAccess = await resolveSubagentMcpAccess.call(this, request);
      const childToolAllowlist = resolveSubagentToolAllowlist.call(
        this,
        request,
        childMcpAccess.snapshot?.tools.map((descriptor) => toMcpToolName(descriptor)) ?? [],
      );
      validateSubagentMcpRequirements(request, childToolAllowlist, childMcpAccess);
      const childMode = resolveSubagentPermissionMode(
        this.getPlanEnabled() ? "plan" : this.config.mode,
        request.permissionMode,
        builtInExplore,
      );
      const childSkillPort = resolveSubagentSkillPort(
        this.skillPort,
        request.profile.skills,
        request.profile.skillInheritance,
      );
      const baseChildModelFactory = modelOverride
        ? createSubagentOverrideModelFactory(modelOverride, this.modelFactory)
        : inheritedModel
          ? createInheritedSubagentModelFactory(childSelection, effort.applied ? inheritedModel.bind({ ...inheritedModel.options, reasoningLevel: effort.selection.options?.reasoningLevel }) : inheritedModel, this.modelFactory)
          : this.modelFactory;
      if (!baseChildModelFactory) {
        throw createCoreError(
          CoreErrorType.ConfigurationError,
          `Subagent model factory cannot resolve ${childSelection.providerId}/${childSelection.modelId}`,
          { recoverable: true },
        );
      }
      const childModel = baseChildModelFactory({ selection: childSelection });
      const childModelFactory: NonNullable<AgentRuntimeDeps["modelFactory"]> = (target) =>
        target.selection.providerId === childSelection.providerId &&
        target.selection.modelId === childSelection.modelId &&
        target.selection.options?.reasoningLevel === childSelection.options?.reasoningLevel
          ? childModel
          : baseChildModelFactory(target);
      const parentToolCallId = traceStringAttribute(request.traceContext, "parentToolCallId");
      // The Diplomatic Port ( permission broker + provider runtime headers): and dwf actor, legacy
      // workflow child Sharing the same origin, routing from identity united to the same runtime The session.
      const childClientPorts = deriveChildClientPorts(
        {
          permissionBroker: this.permissionBroker,
          ...(this.providerRuntimeHeadersPort === undefined
            ? {}
            : { providerRuntimeHeadersPort: this.providerRuntimeHeadersPort }),
        },
        {
          agentId: request.agentId,
          agentType: request.agentType,
          childSessionId: request.sessionId,
          description: request.description,
          parentSessionId: this.sessionId,
          parentToolCallId,
          ...(request.traceContext.turnId === undefined
            ? {}
            : { parentTurnId: request.traceContext.turnId }),
        },
      );
      const mirroredToolNameByChildToolCallId = new Map<string, string>();
      let sessionReadyNotified = false;
      const notifySessionReady = async () => {
        if (sessionReadyNotified) return;
        await request.onSessionReady?.({ permissionMode: childMode === "plan" ? "plan" : childMode });
        sessionReadyNotified = true;
      };
      // specs/subagent-isolation.md: an isolated profile works in its own clone of the project.
      const isolation =
        request.profile.isolation === "clone" && deps.executionPort
          ? await prepareIsolatedSubagentWorkspace({
              executionPort: deps.executionPort,
              workspaceRoot: request.workspaceRoot,
              ...(this.config.workspaceIdentity ? { workspaceIdentity: String(this.config.workspaceIdentity) } : {}),
              storageRoot: join(this.config.subagents?.outputRootDir ?? join(request.workspaceRoot, ".orvlet"), "workspaces"),
              childSessionId: String(request.sessionId),
              ...(request.profile.environment ? { environment: request.profile.environment } : {}),
            })
          : undefined;
      if (request.profile.isolation === "clone" && !isolation) {
        throw createCoreError(CoreErrorType.ConfigurationError, "An isolated subagent needs an execution port.", {
          recoverable: true,
        });
      }
      const childWorkingDirectory = isolation?.root ?? request.workingDirectory;
      const { forkPrefix, note: forkNote } = resolveForkSeed(this, {
        profile: request.profile,
        ...(request.resumeFromStore === undefined ? {} : { resumeFromStore: request.resumeFromStore }),
        ...(parentToolCallId ? { parentToolCallId } : {}),
        childSelection,
      });
      const childPrompt = forkNote ? `${forkNote}\n\n${request.prompt}` : request.prompt;
      // A fork child is built without the Agent dispatch tools, whatever the nesting depth
      // allows other subagents (specs/forked-subagents.md "3. The tool list"): they stay in
      // the parent's listed prefix, the child is told they are unavailable, and a call fails
      // the registry lookup. Other team tools stay listed and are refused by the offered gate.
      const effectiveChildToolAllowlist = forkPrefix
        ? childToolAllowlist.filter((toolName) => !isSubagentDispatchToolName(toolName))
        : childToolAllowlist;
      const inheritsAvailableTools =
        request.allowedTools.length === 0 || request.allowedTools.includes("*");
      const parentHasExplicitToolList =
        Boolean(this.config.toolAllowlist?.length) &&
        !this.config.toolAllowlist!.includes("*") &&
        this.config.toolAllowlistInherited !== true;
      const childToolAllowlistInherited = inheritsAvailableTools && !parentHasExplicitToolList;
      this.logger?.debug("Starting subagent child runtime", {
        parentSessionId: this.sessionId,
        childSessionId: request.sessionId,
        agentType: request.agentType,
      });
      const childRuntime = new AgentRuntime(
        request.sessionId,
        {
          // previous plan It does not contain basic authorities; after disintegration inherits the full state, avoiding the re-establishment of the structurer build.
          mode: childMode === "plan" ? this.config.mode : childMode,
          planEnabled: childMode === "plan",
          // The impact of the model choice is not only at the end request.model: MCS, Internal search and token/media The budget will
          // child runtime within the default model Preformed plastic. synchronized child Therefore, the whole set must be implemented
          // The layout is directed to the father turn The picture; runner It is prohibited from turning backward provider registry by Father turn
          // finally Clean up, the photo will not be recoverable session The configuration.
          modelSelection: cloneModelSelection(childSelection),
          modelContextBudgetStrategy: this.config.modelContextBudgetStrategy,
          onCompactModelCompletion: circuitGuard.observeCompactCompletion,
          // A custom agent's own threshold applies to its runs only (specs/agent-profiles.md).
          compact: applyAgentAutoCompactThreshold(this.config.compact, request.profile.autoCompact),
          workingDirectory: childWorkingDirectory,
          // The model is only performed by child Active Model Projects in Context; envInfo Not to save the second model facts.
          envInfo: { ...childRuntimeEnvInfo, cwd: childWorkingDirectory },
          // Explore No current configuration to succeed the main session before subrun, Protocol The table is default
          // enable modelStreaming, The request will be returned generateText. Part of OpenAI-compatible The end point
          // Also returned in the non-flow request SSE `data:` and the generateText It will be normal JSON Analysis and reporting
          // Invalid JSON response; Hereditary Father can give the Son agent Go the same with the main link streamText the word.
          modelStreaming: this.config.modelStreaming,
          skillInstructionsEnabled: this.config.skillInstructionsEnabled,
          bashTimeoutPolicy: this.config.bashTimeoutPolicy,
          midConversationSystem: this.config.midConversationSystem,
          bashShellSelection,
          // child Only the Father runtime has been analyzed instructions snapshot; Project Context Not inherited yet.
          currentDate: this.contextSourceSnapshot?.currentDate ?? this.config.currentDate,
          // A fork profile starts from the parent's last agent-step request (specs/forked-subagents.md).
          ...(forkPrefix ? { forkPrefix } : {}),
          subagentContext: {
            agentPrompt: agentPrompt ?? "",
            ...(agentsMdInstructions ? { userInstructions: agentsMdInstructions } : {}),
          },
          agentName: `orvlet-${request.agentType}`,
          // A Markdown profile is a custom agent with its own private database (specs/agent-data.md).
          // The key names the profile's source: a project file cannot reach a user agent's data.
          ...(request.profile.source !== "built-in"
            ? {
                agentDataKey: agentDataKeyForProfile(
                  request.profile,
                  agentDataProjectIdentity(this.config, this.workspaceRoot),
                ),
              }
            : {}),
          // The child shares its task's team board: the task's board key (identity, else the task's
          // original workspace root), never the child's own working directory (a Bash cd or /cd moves it).
          teamWorkspaceIdentity:
            this.config.teamWorkspaceIdentity ?? (this.config.workspaceIdentity?.toString().trim() || this.workspaceRoot),
          maxTurns: request.maxTurns ?? this.config.subagents?.maxTurns ?? 4,
          parentSessionId: this.sessionId,
          // The root origin of the turn that starts this subagent (row #3453).
          parentTurnOrigin: childRuntimeParentOrigin(this),
          taskType: "subagent_child",
          ephemeral: inheritSubagentEphemeralState(this.config.ephemeral),
          // The dynamic work-flowing grass door must be structurally inherited:
          // The father’s session is closed and the son’s agent is open Agent The tool becomes the back door around the gray. default route ( child inherited
          // Father registry The name of the tool was enough, but**customized agent profile clearly written
          // `allowedTools: ["CreateWorkflow"]` I will jump through that meeting**, Only this way can be stopped.
          dynamicWorkflowEnabled: this.config.dynamicWorkflowEnabled,
          // default subagent has been from Explore Adjusted to general-purpose.
          // toolset No longer depend on DEFAULT_SUBAGENT_TYPE, Otherwise, the general agent Could be downgraded to read-only search tool surface.
          toolset: builtInExplore ? "explore" : "main",
          toolAllowlist: effectiveChildToolAllowlist,
          ...(childToolAllowlistInherited ? { toolAllowlistInherited: true } : {}),
          toolDisallowlist: this.config.toolDisallowlist,
          // A read-only main-agent profile binds its subagents too (specs/agent-profiles.md); the
          // child keeps its own prompt, so only the enforcement is inherited.
          ...(this.config.agentProfile?.readOnly
            ? { agentProfile: { ...this.config.agentProfile, instructions: "" } }
            : {}),
          // A bounded run's children draw from the same budget (specs/dots.md, "Bounded runs").
          ...(toolStepBudgetForChild(this) ? { toolStepBudget: toolStepBudgetForChild(this) } : {}),
          embeddedSearchBackend: this.config.embeddedSearchBackend,
          nativeSearchEnhancementsEnabled: this.config.nativeSearchEnhancementsEnabled,
          // Subagents search the web the same way as their parent (specs/web-search.md).
          ...(this.config.webSearch ? { webSearch: this.config.webSearch } : {}),
          ...(this.config.promptInjection ? { promptInjection: this.config.promptInjection } : {}),
          // A subagent of a phone-local conversation is local-only and never drives the phone (row 1706).
          ...(this.config.phoneControl?.localOnly ? { phoneControl: { localOnly: true as const } } : {}),
          ...(this.config.gitAgentPolicy ? { gitAgentPolicy: this.config.gitAgentPolicy } : {}),
          // A subagent may start subagents of its own while its children stay within the depth
          // limit (default 3; 1 turns nesting off), drawing from the task's shared caps.
          subagents: childSubagentsConfig(this),
          mcp: childMcpAccess.config,
        },
        {
          agentTelemetry: this.agentTelemetry.port,
          agentTelemetryCausation: this.agentTelemetry.captureCausation(),
          // The front child The life cycle is given by the father Agent Tool await, Use the real father Span; The Background child
          // Maybe late than my father Tool/Turn Ended as independence Trace using Link maintain the causal relationship.
          agentTelemetryCausationMode: request.background ? "linked_root" : "child",
          eventStore: this.eventStore,
          sessionStore: deps.sessionStore,
          // The child runtime The model of the inheritance father requests access port: subagent The request provider I see the same,
          // They should feed the controller signals like the father observer And also observer).
          modelRequestAdmission: this.modelRequestAdmission,
          modelFactory: childModelFactory,
          resolveEffectiveModelSelection: deps.resolveEffectiveModelSelection,
          // The child runtime They continue to use themselves request.sessionId The event is sustainable and trace Interacting; interacting with external
          // (permission / AskUserQuestion / provider runtime headers) all goes back to Dad session —
          // The table UI I only know my father task of sessionId. The origin is gathering deriveChildClientPorts somewhere ,
          // dwf actor and legacy workflow child Go the same.
          ...childClientPorts,
          coordinatorResponsePort: createCoordinatorResponsePort({
            agentId: request.agentId,
            agentType: request.agentType,
            childSessionId: request.sessionId,
            parentToolCallId,
            enqueue: (input) => this.enqueueSubagentMessage(input),
          }),
          // Explore Use independent read-only missions configurations; general-purpose and customized agent The father’s authority service.
          permissionService: builtInExplore
            ? new PermissionService(defaultPermissionConfig)
            : this.permissionService,
          toolScheduler: deps.toolScheduler ?? defaultScheduler,
          executionPort: isolation?.executionPort ?? deps.executionPort,
          fileSystemPort: deps.fileSystemPort,
          // Explore The child will be exposed WebFetch, No heir before runtime of
          // HTTP client port, The result is that the tool throws the configuration errors before a real request is sent, rather than a network request fails.
          httpClientPort: deps.httpClientPort,
          webSearchBackendPort: deps.webSearchBackendPort,
          imageProcessorPort: deps.imageProcessorPort,
          pdfDocumentPort: deps.pdfDocumentPort,
          videoProcessorPort: deps.videoProcessorPort,
          lspPort: deps.lspPort,
          formatterPort: deps.formatterPort,
          structuralSearchPort: deps.structuralSearchPort,
          memoryRoot: persistentMemory?.rootDir,
          mcpPort: childMcpAccess.port,
          skillPort: childSkillPort,
          artifactStore: deps.artifactStore,
          agentDataStore: deps.agentDataStore,
          appVersion: this.appVersion,
          eventSink: {
            onSessionEvent: async (event) => {
              request.reportActivity?.();
              request.reportEvent?.(event);
              circuitGuard.observe(event);
              // child runtime The incident has been childSessionId The old link, but the old link
              // A small amount of mirror parent sink, causes UI Subscribe to child topic Only after opening
              // of hydration, The subsequent stream content will not be updated. raw child event Notify Dad runtime of
              // The outside sinks, Not again append, Therefore, it is not repeated to be sustained; bootstrap Again to press event.sessionId
              // Take it to the route child publisher.
              await this.notifyEventSinks(event, {
                ...request.traceContext,
                sessionId: request.sessionId,
              });
              const mirroredEvent = mirrorSubagentToolEvent(event, {
                agentId: request.agentId,
                agentType: request.agentType,
                background: request.background,
                childSessionId: request.sessionId,
                description: request.description,
                parentSessionId: this.sessionId,
                parentToolCallId,
                parentTurnId: request.traceContext.turnId,
                toolNameByChildToolCallId: mirroredToolNameByChildToolCallId,
              });
              if (!mirroredEvent) return;

              // parent mirror Retain synonym: Father session only sees subagent The summary/Tools of activity, raw child
              // It does not contaminate the father timeline.
              await this.notifyEventSinks(mirroredEvent, {
                ...request.traceContext,
                sessionId: this.sessionId,
              });
            },
          },
          logger: this.logger,
          traceContext: request.traceContext,
        },
      );

      const resumesExistingChild = request.resumeFromStore === true;
      if (resumesExistingChild) {
        await childRuntime.resumeFromStore({
          traceContext: request.traceContext,
        });
      } else {
        // Father Session SubagentSpawned, child The first round executeTurn It was falling.
        // The directory query will read less than one between the two child. Here’s an upgrade of the persistence to the release of the front gate.
        await childRuntime.ensureSessionPersistedForExternalActivity(childPrompt, {
          traceContext: request.traceContext,
        });
      }
      await notifySessionReady();
      if (!resumesExistingChild) {
        // New child The final model may be from the inheritance lite or profile It’s the first round, it’s the second round
        // Real-time projection facts, also cold recovery must be retained transcript the border; resume Not to repeat writing.
        childRuntime.recordPendingModelChange({
          toModel: childSelection,
          toModelLabel: `${childSelection.providerId}/${childSelection.modelId}`,
        });
        await childRuntime.emitModelSelected({
          modelSelection: childSelection,
          effectiveReasoningLevel: childModel.options.reasoningLevel,
          previousModelSelection: null,
          traceContext: request.traceContext,
        });
      }
      request.registerMessageSink?.(createSubagentMessageSink(childRuntime, request));
      // SubagentStop runs in this (parent) runtime, which owns the configured hooks.
      let subagentOutcome: "completed" | "failed" | "cancelled" = "failed";
      let subagentResponse = "";
      let memoryTicket: Awaited<ReturnType<typeof admitSubagentLocalModelMemory>>;
      // A child whose profile names the browser tool uses this task's browser session while it
      // runs (specs/browser-use.md, "Browser subagent and /browser"); the delegation ends with it.
      const browserDelegated = shouldDelegateBrowserToSubagent(request.profile, builtInExplore);
      if (browserDelegated) {
        getBrowserSiteActivity().delegateBrowser(String(request.sessionId), {
          ownerSessionId: String(this.sessionId),
          ...(request.traceContext.turnId ? { ownerTurnId: String(request.traceContext.turnId) } : {}),
          agentType: request.agentType,
        });
      }
      try {
        // A child on a model served from this Mac waits for memory instead of starting.
        memoryTicket = await admitSubagentLocalModelMemory.call(this, {
          model: childModel,
          request,
          ...(options?.signal === undefined ? {} : { signal: options.signal }),
        });
        circuitGuard.start();
        const turnResult = await childRuntime.executeTurn(childPrompt, undefined, {
          abortSignal: options?.signal,
          // The child Runtime the first-turn input comes from the parent Agent, Instead of real users directly enter; keep the source facts, avoid
          // Subagent Turn in Trace The success rate report is classified as user.
          inputSource: "subagent",
          inputPresentation: "coordinator_input",
          traceContext: request.traceContext,
        });
        if (circuitGuard.tripped) {
          subagentOutcome = "failed";
          throw createCoreError(CoreErrorType.ToolExecutionFailed, circuitGuard.tripped.message, { recoverable: true });
        }
        subagentOutcome = options?.signal?.aborted === true ? "cancelled" : "completed";
        subagentResponse = turnResult.response;
        return turnResult;
      } catch (error) {
        if (circuitGuard.tripped) {
          subagentOutcome = "failed";
          throw createCoreError(CoreErrorType.ToolExecutionFailed, circuitGuard.tripped.message, { recoverable: true });
        }
        subagentOutcome = options?.signal?.aborted === true ? "cancelled" : "failed";
        throw error;
      } finally {
        circuitGuard.dispose();
        if (browserDelegated) getBrowserSiteActivity().revokeBrowserDelegation(String(request.sessionId));
        memoryTicket?.release();
        await finishSubagentChildRun({
          // An isolated subagent's clone is removed now, so its background work cannot outlive it.
          cancelled: options?.signal?.aborted === true || isolation !== undefined,
          childRuntime,
          runStopHook: () =>
            this.runSubagentStopHooks({
              agentId: request.agentId,
              agentType: request.agentType,
              subagentSessionId: request.sessionId,
              outcome: subagentOutcome,
              response: subagentResponse,
              traceContext: request.traceContext,
            }),
          traceContext: request.traceContext,
        });
        await isolation?.dispose();
      }
    },
  });
  const limits = this.config.subagentLimits;
  const envCap = readSubagentEnvCap(process.env);
  if (!limits && envCap === undefined) return port;
  return withSubagentLimits(port, {
    read: limits?.read ?? (async () => ({ allowed: true, source: { allowed: "default", maxConcurrent: "default" } })),
    ...(envCap !== undefined ? { envCap } : {}),
    logger: this.logger,
  });
}

/**
 * Ends a subagent child run: its background work is sealed (and cancelled after Stop) first, then
 * the SubagentStop hook starts. The hook only observes (specs/hooks.md), so it is not awaited: a slow
 * hook never delays Stop or the parent turn. The hook runner bounds it with the configured hook
 * timeout and logs a failure.
 */
export async function finishSubagentChildRun(input: {
  cancelled: boolean;
  childRuntime: Pick<
    AgentRuntime,
    "sealBackgroundTaskNotifications" | "cancelRunningRuntimeBackgroundTasks"
  >;
  runStopHook: () => Promise<void>;
  traceContext: TraceContext;
}): Promise<void> {
  input.childRuntime.sealBackgroundTaskNotifications({
    reason: input.cancelled ? "subagent_cancelled" : "subagent_terminal",
    traceContext: input.traceContext,
  });
  if (input.cancelled) {
    await input.childRuntime.cancelRunningRuntimeBackgroundTasks({
      reason: "subagent_cancelled",
      traceContext: input.traceContext,
    });
  }
  void Promise.resolve()
    .then(input.runStopHook)
    .catch(() => undefined);
}

function resolveSubagentEmbeddedSearchEnabled(): boolean {
  const embeddedSearchDecision = resolveEmbeddedSearchBranchCapability({
    bashAvailable: true,
  });

  return embeddedSearchDecision.useEmbeddedSearchBranch;
}

function createInheritedSubagentModelFactory(
  inheritedSelection: ModelSelection,
  inheritedModel: Model,
  fallbackFactory: AgentRuntimeDeps["modelFactory"],
): NonNullable<AgentRuntimeDeps["modelFactory"]> {
  return (target) => {
    if (
      target.selection.providerId === inheritedSelection.providerId &&
      target.selection.modelId === inheritedSelection.modelId &&
      target.selection.options?.reasoningLevel === inheritedSelection.options?.reasoningLevel
    ) {
      // Selection Keep the disturbance of the manifest intention; cannot take it and Active Model The Complete effective
      // options Comparison, otherwise the default value will inevitably lead to re-use failure and child Reinterpretation can be changed Registry.
      return inheritedModel;
    }
    return fallbackFactory(target);
  };
}

function modelSelectionFromActiveModel(model: Model): ModelSelection {
  const reasoningLevel = model.options.reasoningLevel;
  return {
    providerId: model.providerId,
    modelId: model.modelId,
    ...(reasoningLevel ? { options: { reasoningLevel } } : {}),
  };
}

function createSubagentOverrideModelFactory(
  override: NonNullable<SubagentRunOptions["modelOverride"]>,
  fallbackFactory: AgentRuntimeDeps["modelFactory"],
): AgentRuntimeDeps["modelFactory"] {
  return (target) => {
    return fallbackFactory({
      ...target,
      selection: override.selection,
      requestDependencies: override.requestDependencies,
    });
  };
}

/**
 * Exported for tests. A subagent, the built-in Explore included, never runs with more access than
 * the parent task: without a profile mode it follows the parent's mode (specs/tool-approvals.md).
 * Explore once ran in Full access here whatever the parent's mode; `_builtInExplore` stays in the
 * signature so the call site and tests state that Explore gets no mode of its own.
 */
export function resolveSubagentPermissionMode(
  parentMode: AgentRuntimeInternal["config"]["mode"],
  permissionMode: ExploreSubagentRuntimeRequest["permissionMode"],
  _builtInExplore: boolean,
): AgentRuntimeInternal["config"]["mode"] {
  const wanted = permissionMode === "plan" ? "plan" : permissionMode === "auto" ? "auto" : parentMode;
  return capSubagentPermissionMode(parentMode, wanted);
}

/** How much a mode lets the agent do without asking; a child is capped at its parent's rank (row 3230). */
type ChildMode = NonNullable<AgentRuntimeInternal["config"]["mode"]>;
const PERMISSION_MODE_RANK: Record<ChildMode, number> = {
  plan: 0,
  auto: 0, // reserved: every call is denied, so it grants nothing
  build: 1,
  edit: 2,
  yolo: 3,
  turbo: 3,
};

/** The requested child mode, or the parent's when the request would give the child more than the parent has. */
export function capSubagentPermissionMode(
  parentMode: AgentRuntimeInternal["config"]["mode"],
  wanted: AgentRuntimeInternal["config"]["mode"],
): AgentRuntimeInternal["config"]["mode"] {
  const rank = (mode: AgentRuntimeInternal["config"]["mode"], unknown: number) => (mode === undefined ? unknown : (PERMISSION_MODE_RANK[mode] ?? unknown));
  return rank(wanted, Infinity) <= rank(parentMode, 0) ? wanted : parentMode;
}

/** Exported for tests; the parent allowlist is a ceiling for explicit tool lists. */
export function resolveSubagentToolAllowlist(
  this: AgentRuntimeInternal,
  request: ExploreSubagentRuntimeRequest,
  visibleMcpToolNames: readonly string[],
): readonly string[] {
  const disallowedRules = buildSubagentChildDisallowRules([
    ...(this.config.toolDisallowlist ?? []),
    ...(request.disallowedTools ?? []),
  ]);
  const childMayStartSubagents = childSubagentsConfig(this).enabled === true;
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  if (inheritsAvailableTools) {
    const parentAllowedMcpToolNames = filterMcpToolNamesByParentAllowlist(
      visibleMcpToolNames,
      this.config.toolAllowlist,
    );
    const availableToolNames = [
      ...this.getTools()
        // child MCP must be with parent start snapshot Use the same group descriptor,
        // Not from another part registry The view is redirected.
        .filter((tool) => tool.permission?.permission !== "mcp")
        .map((tool) => tool.name),
      ...parentAllowedMcpToolNames,
    ];
    return appendCoordinatorResponseTool(
      [...new Set(availableToolNames)]
        // A subagent keeps the Agent tool only while it may start subagents of its own (depth limit).
        .filter((toolName) => childMayStartSubagents || !isSubagentDispatchToolName(toolName))
        .filter((toolName) => filterSubagentChildToolNames([toolName], disallowedRules).length > 0),
    );
  }
  if (request.allowedTools.length > 0) {
    // The parent's allowlist (for example a main-agent profile's `tools`) is a ceiling: an
    // explicit subagent tool list can only narrow it (specs/agent-profiles.md).
    const { toolAllowlist: ceiling } = constrainChildToolListsToParent(
      { toolAllowlist: this.config.toolAllowlist },
      { toolAllowlist: request.allowedTools },
    );
    // Row 3230: a child is granted nothing its parent lacks. A plain tool name the parent does not have is dropped; rule
    // patterns (`Bash(git:*)`, `mcp__server__*`) keep their meaning and are still bound by the parent's lists above.
    const parentToolNames = new Set<string>([
      ...this.getTools().map((tool) => tool.name),
      ...filterMcpToolNamesByParentAllowlist(visibleMcpToolNames, this.config.toolAllowlist),
    ]);
    const bounded = (ceiling ?? request.allowedTools).filter(
      (name) => !/^[A-Za-z][A-Za-z0-9_]*$/u.test(name) || parentToolNames.has(name),
    );
    return appendCoordinatorResponseTool(filterSubagentChildToolNames(bounded, disallowedRules));
  }
  return appendCoordinatorResponseTool([]);
}

function filterMcpToolNamesByParentAllowlist(
  toolNames: readonly string[],
  parentAllowlist: readonly string[] | undefined,
): readonly string[] {
  if (parentAllowlist === undefined) return toolNames;
  const allowed = new Set(parentAllowlist);
  return toolNames.filter((toolName) => allowed.has(toolName));
}

function isModelVisibleMcpToolName(toolName: string): boolean {
  return toolName.startsWith("mcp__");
}

function appendCoordinatorResponseTool(toolNames: readonly string[]): readonly string[] {
  if (toolNames.includes(RESPOND_TO_COORDINATOR_TOOL_NAME)) {
    return toolNames;
  }

  // child Control of the canal profile The list of tools is limited; overall toolDisallowlist Still in runtime Registration border enters into force.
  return [...toolNames, RESPOND_TO_COORDINATOR_TOOL_NAME];
}

interface ResolvedSubagentMcpAccess {
  config: { enabled?: boolean } | undefined;
  port: McpPort | undefined;
  snapshot: McpConnectionSnapshot | undefined;
}

export async function resolveSubagentMcpAccess(
  this: AgentRuntimeInternal,
  request: ExploreSubagentRuntimeRequest,
): Promise<ResolvedSubagentMcpAccess> {
  if (!shouldBorrowParentMcp(request)) {
    return { config: undefined, port: undefined, snapshot: undefined };
  }

  const scopedServerNames = request.profile.mcpServers?.length
    ? request.profile.mcpServers
    : undefined;
  if (!this.mcpPort || this.config.mcp?.enabled === false) {
    if (scopedServerNames) {
      throw createSubagentMcpUnavailableError(request);
    }
    return {
      config: this.config.mcp?.enabled === false ? { enabled: false } : undefined,
      port: undefined,
      snapshot: undefined,
    };
  }

  // child There is no connection life cycle, only reuse parent constructor The launch image has been created.
  // The parent's profile server list (specs/agent-profiles.md) is a ceiling: a subagent never sees
  // or calls a server the task's profile hides, whatever its own profile names.
  const unscopedParentSnapshot = await this.mcpStartupPromise;
  const parentStartupSnapshot = unscopedParentSnapshot
    ? scopeMcpConnectionSnapshot(
        unscopedParentSnapshot,
        resolveProfileMcpServerScope(
          this.config.agentProfile?.mcpServers,
          profileBuiltInServers(
            this.config.mcp?.builtInServerNames,
            this.config.agentProfile?.hiddenBuiltInMcpServers,
          ),
        ),
      )
    : undefined;
  if (!parentStartupSnapshot) {
    if (scopedServerNames) {
      throw createSubagentMcpUnavailableError(request);
    }
    return { config: undefined, port: undefined, snapshot: undefined };
  }

  const enabledForTask = (serverName: string) => !this.taskDisabledMcpServers?.has(serverName);
  const unavailableScopedServerNames = (scopedServerNames ?? []).filter(
    (serverName) => !enabledForTask(serverName) || parentStartupSnapshot.statuses[serverName]?.status !== "connected",
  );
  if (unavailableScopedServerNames.length > 0) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Required MCP server is disconnected or disabled for this task: ${unavailableScopedServerNames.join(", ")}`,
      {
        context: {
          agentType: request.agentType,
          missingMcpServers: unavailableScopedServerNames,
        },
        recoverable: true,
      },
    );
  }

  const borrowed = createBorrowedSubagentMcpAccess(
    this.mcpPort,
    parentStartupSnapshot,
    scopedServerNames,
    enabledForTask,
  );
  return {
    config: { enabled: true },
    port: borrowed.port,
    snapshot: borrowed.snapshot,
  };
}

function shouldBorrowParentMcp(request: ExploreSubagentRuntimeRequest): boolean {
  if ((request.profile.mcpServers?.length ?? 0) > 0) return true;
  if (request.allowedTools.length === 0 || request.allowedTools.includes("*")) return true;
  return request.allowedTools.some((toolName) => {
    const normalized = toolName.trim();
    return isConcreteMcpToolName(normalized) || isMcpServerSelector(normalized);
  });
}

function validateSubagentMcpRequirements(
  request: ExploreSubagentRuntimeRequest,
  effectiveAllowedTools: readonly string[],
  access: ResolvedSubagentMcpAccess,
): void {
  const inheritsAvailableTools =
    request.allowedTools.length === 0 || request.allowedTools.includes("*");
  if (inheritsAvailableTools) return;

  const normalizedAllowedTools = effectiveAllowedTools.map((toolName) => toolName.trim());
  const requiredToolNames = normalizedAllowedTools.filter(isConcreteMcpToolName);
  const requiredServerNames = extractRequiredMcpServerNames(
    normalizedAllowedTools.filter(isMcpServerSelector),
  );
  if (requiredToolNames.length === 0 && requiredServerNames.length === 0) return;
  if (!access.port || !access.snapshot) {
    throw createSubagentMcpUnavailableError(request, requiredToolNames);
  }
  const snapshot = access.snapshot;

  const unavailableServerNames = requiredServerNames.filter(
    (serverName) => !matchesRequiredMcpServer(serverName, snapshot.statuses),
  );
  if (unavailableServerNames.length > 0) {
    throw createCoreError(
      CoreErrorType.ConfigurationError,
      `Required MCP server is not connected: ${unavailableServerNames.join(", ")}`,
      {
        context: {
          agentType: request.agentType,
          missingMcpServers: unavailableServerNames,
        },
        recoverable: true,
      },
    );
  }

  const visibleToolNames = new Set(snapshot.tools.map((descriptor) => toMcpToolName(descriptor)));
  const missingToolNames = requiredToolNames.filter((toolName) => !visibleToolNames.has(toolName));
  if (missingToolNames.length === 0) return;

  throw createCoreError(
    CoreErrorType.ConfigurationError,
    `Required MCP tool is not available in the parent startup snapshot: ${missingToolNames.join(", ")}`,
    {
      context: {
        agentType: request.agentType,
        missingMcpTools: missingToolNames,
      },
      recoverable: true,
    },
  );
}

function isConcreteMcpToolName(toolName: string): boolean {
  return isModelVisibleMcpToolName(toolName) && !isMcpServerSelector(toolName);
}

function isMcpServerSelector(toolName: string): boolean {
  return toolName === "mcp" || (toolName.startsWith("mcp__") && toolName.endsWith("__*"));
}

function createSubagentMcpUnavailableError(
  request: ExploreSubagentRuntimeRequest,
  requiredToolNames: readonly string[] = [],
) {
  return createCoreError(
    CoreErrorType.ConfigurationError,
    "Subagent MCP is unavailable because the parent startup snapshot is unavailable",
    {
      context: {
        agentType: request.agentType,
        requiredMcpTools: requiredToolNames,
      },
      recoverable: true,
    },
  );
}

function resolveSubagentSkillPort(
  parentSkillPort: SkillPort | undefined,
  skillNames: readonly string[] | undefined,
  inheritance?: "none",
): SkillPort | undefined {
  // `none` (specs/sdk-inline-skills.md): no skill port, so the child runtime offers no Skill tool.
  if (!parentSkillPort || inheritance === "none") return undefined;
  return new FilteredSkillPort(
    parentSkillPort,
    skillNames && skillNames.length > 0 ? new Set(skillNames) : undefined,
  );
}

class FilteredSkillPort implements SkillPort {
  constructor(
    private readonly parent: SkillPort,
    private readonly allowedSkills: ReadonlySet<string> | undefined,
  ) {}

  async discoverSkills(
    request: Parameters<SkillPort["discoverSkills"]>[0],
    options?: SkillOperationOptions,
  ): Promise<SkillLoadOutcome> {
    const outcome = await this.parent.discoverSkills(request, options);
    const skills = outcome.skills.filter((skill) => this.isAllowedSkill(skill));
    return {
      ...outcome,
      skills,
      totalDiscovered: skills.length,
    };
  }

  async loadSkill(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<SkillContent> {
    const resolvedName = await this.resolveAllowedSkillRequestName(request, options);
    if (!resolvedName) {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        "Skill is not allowed for subagent",
        {
          context: {
            allowedSkills: this.allowedSkills ? [...this.allowedSkills] : [],
            skill: request.name,
            toolName: "Skill",
          },
          recoverable: true,
        },
      );
    }
    return this.parent.loadSkill({ ...request, name: resolvedName }, options);
  }

  private isAllowedSkill(skill: SkillContent["metadata"]): boolean {
    return (
      this.allowedSkills === undefined ||
      this.allowedSkills.has(skill.name) ||
      (skill.qualifiedName !== undefined && this.allowedSkills.has(skill.qualifiedName))
    );
  }

  private async resolveAllowedSkillRequestName(
    request: Parameters<SkillPort["loadSkill"]>[0],
    options?: SkillOperationOptions,
  ): Promise<string | undefined> {
    const outcome = await this.discoverSkills(
      {
        workingDirectory: request.workingDirectory,
        roots: request.roots,
        trace: request.trace,
      },
      options,
    );
    const matches = outcome.skills.filter((skill) => matchesSkillRequestName(skill, request.name));
    if (matches.length === 0) {
      return undefined;
    }
    if (matches.length > 1) {
      throw createCoreError(
        CoreErrorType.ToolExecutionFailed,
        "Skill name is ambiguous for subagent; use the fully qualified skill name",
        {
          context: {
            allowedSkills: this.allowedSkills ? [...this.allowedSkills] : [],
            matchingSkills: matches.map((skill) => skill.qualifiedName ?? skill.name),
            skill: request.name,
            toolName: "Skill",
          },
          recoverable: true,
        },
      );
    }
    // Seeed skills The list will take plugin skill Showing as qualified name, and declared bare alias It can also be loaded.
    // The child agent by bare alias When calling, first link back after filtering metadata, Avoid Father by the same name skill The wrong load.
    return matches[0]?.qualifiedName ?? matches[0]?.name;
  }
}

function matchesSkillRequestName(skill: SkillContent["metadata"], requestName: string): boolean {
  return skill.name === requestName || skill.qualifiedName === requestName;
}

function traceStringAttribute(
  traceContext: { attributes?: Record<string, string | number | boolean> },
  key: string,
): string | undefined {
  const value = traceContext.attributes?.[key];
  return typeof value === "string" ? value : undefined;
}

/**
 * Whether a child may use its parent task's browser (specs/browser-use.md, "Browser subagent and
 * /browser"): only a profile that names the browser tool itself; never Explore, never `*`.
 */
export function shouldDelegateBrowserToSubagent(
  profile: { tools?: readonly string[] },
  builtInExplore: boolean,
): boolean {
  if (builtInExplore) return false;
  return (profile.tools ?? []).some((tool) => tool === "mcp__node_repl__js" || tool === "js");
}
