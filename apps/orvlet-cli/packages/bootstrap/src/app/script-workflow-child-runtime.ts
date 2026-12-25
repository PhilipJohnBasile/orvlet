import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import { join } from "node:path";
import { createNodeContextSourceAdapter } from "@orvlet/adapters/context";
import { applyTaskPermissionProfile, createTaskExecutionPort } from "./task-execution-port.js";
import { createNodeFileSystemAdapter } from "@orvlet/adapters/fs";
import { createNodeWebFetchHttpClientAdapter } from "@orvlet/adapters/http";
import { createNodeSkillAdapter } from "@orvlet/adapters/skills";
import type { ConfigResult } from "@orvlet/adapters/config";
import {
  AgentRuntime,
  constrainChildToolListsToParent,
  toolStepBudgetForChild,
  turnOriginStampFor,
  type AgentRuntimeConfig,
  type AgentRuntimeDeps,
  type ChildClientPortsContext,
  type PermissionService,
} from "@orvlet/core";
import {
  type ContextSourcePort,
  type FileSystemPort,
  type HttpClientPort,
  type ImageProcessorPort,
  type JsonSchema,
  type PdfDocumentPort,
  type Logger,
  type McpPort,
  type ModelRequestAdmission,
  type SessionId,
  type SessionStorePort,
  type ToolArtifactStorePort,
  type TraceContext,
  type WorkflowAgentCallInput,
  type WorkflowEscalatePort,
  type WorkflowSubmitPort,
} from "@orvlet/contracts";
import { collectDisabledPaths } from "../skill-command-overrides.js";
import { parseProviderQualifiedModelSelection } from "./provider-registry-selection.js";
import { inheritWorkflowActorExecutionState } from "./workflow-actor-permissions.js";
import type { OrvletAppOptions } from "./types.js";

export interface ScriptWorkflowAgentRuntimeDeps {
  appOptions: OrvletAppOptions;
  appVersion: string;
  artifactStore?: ToolArtifactStorePort;
  configResult: ConfigResult;
  contextSourcePort?: ContextSourcePort;
  fileSystemPort: FileSystemPort;
  httpClientPort?: HttpClientPort;
  imageProcessorPort: ImageProcessorPort;
  pdfDocumentPort?: PdfDocumentPort;
  logger: Logger;
  mcpPort?: McpPort;
  /** The parent session model factory: the child and main turn create models from the same Registry view, rather than freezing each one. */
  modelFactory: NonNullable<AgentRuntimeDeps["modelFactory"]>;
  permissionService: PermissionService;
  runtime: AgentRuntime;
  runtimeConfig: AgentRuntimeConfig;
  sessionId: SessionId;
  sessionStore: SessionStorePort;
  storageRoot: string;
  workingDirectory: string;
}

export function createScriptWorkflowAgentRuntime(input: {
  childSessionId: SessionId;
  deps: ScriptWorkflowAgentRuntimeDeps;
  request: WorkflowAgentCallInput;
  traceContext: TraceContext;
  /** The origin of what started or resumed the run (row #3453); otherwise that of the trace's turn. */
  parentTurnOrigin?: TurnOrigin;
  /**
   * The covered child runtime's cuts configuration. The dwf actor uses the tool `workflowActorToolPolicy` to give them
   * `toolDisallowlist` (the total reduction rule; `request.opts.tools` only expresses an allowlist—the two are not
   * the same freedom).
   */
  configOverrides?: Partial<AgentRuntimeConfig>;
  /**
   * Session-level submit injection registers the session `submit_result` tool (core registers the port based on the port's presence),
   * This is the end of the dwf typed ask channel.
   */
  workflowSubmitPort?: WorkflowSubmitPort;
  /**
   * The mono child agent's typed `submit_result` declaration:
   * when core has registered `{ result: <schema> }`, not arbitrary JSON. It is only meaningful with workflowSubmitPort.
   */
  workflowSubmitSchema?: JsonSchema;
  /**
   * The session escalation port. Its injection registers the session `escalate` tool
   * (core's registration gate is also based on the port's existence); this is the actor's only pathway to seek help when it encounters a real blockade.
   */
  workflowEscalatePort?: WorkflowEscalatePort;
  /**
   * The user allowed Full access for the actors of this run in its confirmation. Honored only
   * while the parent task is in Full access (specs/dynamic-workflows.md, "Permission mode").
   */
  actorsFullAccess?: boolean;
  /**
   * Model request access port. The dwf actor is given by the driver
   * (every model request must first pass through the process-level gate); the legacy `Workflow` tool's subagent is not—without the gate restriction,
   * there are no signals. Like the two tool ports, it is a runtime dependency in the same way.
   */
  modelRequestAdmission?: ModelRequestAdmission;
}): AgentRuntime {
  // The dwf actor takes the configOverrides.workflowActor path to the builder; at this point systemPrompt must
  // The absence (the builder throws when both are present)—the parent session brought its custom system prompt, which must not be given to the agent, so
  // Remove it from the inherited configuration rather than overriding it.
  const { systemPrompt: inheritedSystemPrompt, ...inheritedConfig } = input.deps.runtimeConfig;
  const systemPrompt =
    input.configOverrides?.workflowActor === undefined
      ? (input.request.opts?.systemPrompt ?? inheritedSystemPrompt)
      : undefined;
  const parentSelection = input.deps.runtime.getSessionModelSelection();
  const requestedSelection = input.request.opts?.model
    ? parseProviderQualifiedModelSelection(input.request.opts.model)
    : undefined;
  if (input.request.opts?.model && !requestedSelection) {
    throw new Error(`Workflow child model must be provider-qualified: ${input.request.opts.model}`);
  }
  const modelSelection = requestedSelection ?? parentSelection;
  // The parent session's tool lists and read-only profile are a ceiling for every workflow actor
  // (specs/agent-profiles.md): overrides may only narrow them.
  const parentConfig = input.deps.runtimeConfig;
  // Actors follow the parent task's live permission mode; confirming the workflow is not an
  // approval of everything the actors do (specs/dynamic-workflows.md, "Permission mode").
  const inheritedExecutionState = inheritWorkflowActorExecutionState(
    input.deps.runtime,
    input.actorsFullAccess === true,
  );
  const initialExecutionState = inheritedExecutionState();
  const childToolLists = constrainChildToolListsToParent(parentConfig, {
    toolAllowlist:
      input.configOverrides && "toolAllowlist" in input.configOverrides
        ? input.configOverrides.toolAllowlist
        : input.request.opts?.tools,
    toolDisallowlist: input.configOverrides?.toolDisallowlist,
  });
  return new AgentRuntime(
    input.childSessionId,
    {
      ...inheritedConfig,
      ...(systemPrompt === undefined ? {} : { systemPrompt }),
      agentName: input.request.opts?.agentType ?? "orvlet-workflow",
      maxTurns: input.request.opts?.maxTurns ?? input.deps.runtimeConfig.maxTurns,
      modelSelection,
      parentSessionId: input.deps.sessionId,
      subagents: { enabled: false },
      taskType: "workflow_child",
      workingDirectory: input.deps.workingDirectory,
      ...input.configOverrides,
      // The actor has the origin of the parent turn that started its run; unknown fails closed (row #3453).
      ...(() => {
        const origin = input.parentTurnOrigin ?? turnOriginStampFor(input.deps.runtime, input.traceContext.turnId)?.origin;
        return origin ? { parentTurnOrigin: origin } : {};
      })(),
      // After the overrides: nothing may set an actor's mode except the parent's live state.
      mode: initialExecutionState.mode,
      planEnabled: initialExecutionState.planEnabled,
      toolAllowlist: childToolLists.toolAllowlist,
      toolDisallowlist: childToolLists.toolDisallowlist,
      ...(parentConfig.agentProfile?.readOnly ? { agentProfile: parentConfig.agentProfile } : {}),
      // A bounded run's actors draw from the parent turn's budget (specs/dots.md, "Bounded runs").
      ...(toolStepBudgetForChild(input.deps.runtime)
        ? { toolStepBudget: toolStepBudgetForChild(input.deps.runtime) }
        : {}),
    },
    {
      ...createRuntimeDeps(input.deps, input.traceContext, input.childSessionId, {
        // The diplomatic port is only by the father runtime Drawing: Subsession is not the identity of the client.
        // It is used directly here `appOptions.providerRuntimeHeadersPort` /
        // `deps.permissionBroker`, So the actor with `sess_dwf-…` Ask the table, the table
        // `requireSession` to be wrong, response Never issued, the sub-agent hangs dead before the first model request.
        agentId: input.childSessionId,
        agentType: input.request.opts?.agentType ?? "orvlet-workflow",
        childSessionId: input.childSessionId,
        description:
          input.request.opts?.label ??
          input.configOverrides?.workflowActor?.name ??
          input.request.opts?.agentType ??
          "workflow agent",
        ...(input.traceContext.turnId === undefined
          ? {}
          : { parentTurnId: input.traceContext.turnId }),
      }),
      ...(input.workflowSubmitPort ? { workflowSubmitPort: input.workflowSubmitPort } : {}),
      ...(input.workflowSubmitPort && input.workflowSubmitSchema
        ? { workflowSubmitSchema: input.workflowSubmitSchema }
        : {}),
      ...(input.workflowEscalatePort
        ? { workflowEscalatePort: input.workflowEscalatePort }
        : {}),
      ...(input.modelRequestAdmission
        ? { modelRequestAdmission: input.modelRequestAdmission }
        : {}),
      inheritedExecutionState,
    },
  );
}

function createRuntimeDeps(
  deps: ScriptWorkflowAgentRuntimeDeps,
  traceContext: TraceContext,
  childSessionId: SessionId,
  clientPortsContext: ChildClientPortsContext,
): ConstructorParameters<typeof AgentRuntime>[2] {
  return {
    appVersion: deps.appVersion,
    artifactStore: deps.artifactStore,
    contextSourcePort:
      deps.contextSourcePort ??
      deps.appOptions.contextSourcePort ??
      createNodeContextSourceAdapter({ env: deps.appOptions.env }),
    // The live channel (image) subagent The same paragraph: Original Son Session Event Only**Notification**Father runtime The external sink The collection,
    // The reserve sessionId Let the agreement be detached live session Router: The Father’s Side No More append,
    // So share store Each event is a correct part.
    //
    // must be in**The construction period**to appear:`ensureSessionPersistedForExternalActivity` the SessionTitleUpdated
    // Written by sequenceNumber 1, while v4 networks are continuously waterproofed seq — subscriptions attached after construction start from seq 2 to go,
    // I’ll wait forever for one. I’ll never come again seq 1 (This is the old subscribeEvents The cause of the channel has never been broadcast live success).
    eventSink: {
      onSessionEvent: async (event) => {
        await deps.runtime.notifyExternalChildSessionEvent({
          childSessionId,
          event,
          traceContext,
          // Approval requests of the actor appear in the parent task (specs/dynamic-workflows.md).
          interactionOrigin: clientPortsContext,
        });
      },
    },
    // with Father runtime Shared event store: The child’s case is its own sessionId Fall in the same store by RY,
    // v4 of `loadPersistedEvents(childSessionId)` So in the fate. private memory building store It will never read,
    // transcript It is a permanent emptiness (image) subagent.ts of `eventStore: this.eventStore`).
    eventStore: deps.runtime.getSessionEventStore(),
    // Actors keep the task's permission profile and workspace environment policy
    // (specs/permission-profiles.md, specs/shell-environment-policy.md).
    executionPort: deps.appOptions.executionPort
      ? applyTaskPermissionProfile(deps.appOptions.executionPort, deps.runtimeConfig)
      : createTaskExecutionPort(
          {
            network: {
              httpProxy: deps.configResult.config.network.httpProxy,
              noProxy: deps.configResult.config.network.noProxy,
              caCertFile: deps.configResult.config.network.caCertFile,
            },
            outputRootDir: join(deps.storageRoot, "cli", "exec"),
            processEnv: deps.appOptions.env ?? process.env,
          },
          { workingDirectory: deps.workingDirectory, runtimeConfig: deps.runtimeConfig },
        ),
    fileSystemPort: deps.appOptions.fileSystemPort ?? createNodeFileSystemAdapter(),
    httpClientPort:
      deps.httpClientPort ??
      deps.appOptions.httpClientPort ??
      createNodeWebFetchHttpClientAdapter({
        env: deps.appOptions.env ?? process.env,
        proxyUrl: deps.configResult.config.network.httpProxy,
        noProxy: deps.configResult.config.network.noProxy,
        caCertFile: deps.configResult.config.network.caCertFile,
        timeoutMs: deps.configResult.config.network.timeout,
      }),
    imageProcessorPort: deps.imageProcessorPort,
    pdfDocumentPort: deps.pdfDocumentPort,
    logger: deps.logger,
    mcpPort: deps.mcpPort,
    modelFactory: deps.modelFactory,
    resolveEffectiveModelSelection: deps.appOptions.resolveEffectiveModelSelection,
    // The Host's search backend (specs/web-search.md): actors search like subagents do, so
    // `/research` workflows reach the backend the user chose (specs/multi-agent-commands.md).
    ...(deps.appOptions.webSearchBackendPort ? { webSearchBackendPort: deps.appOptions.webSearchBackendPort } : {}),
    // permissionBroker + providerRuntimeHeadersPort All are here: Father runtime Episode status has been rewritten as parent session.
    ...deps.runtime.createChildClientPorts(clientPortsContext),
    permissionService: deps.permissionService,
    sessionStore: deps.sessionStore,
    skillPort:
      deps.configResult.config.features.skill && deps.configResult.config.skills.enabled
        ? (deps.appOptions.skillPort ??
          createNodeSkillAdapter({
            extraRoots: deps.configResult.config.skills.roots,
            // The script workflow child runtime Not to be banned by users SKILL.md The path.
            disabledPaths: collectDisabledPaths(deps.configResult.config.skillOverrides),
          }))
        : undefined,
    traceContext,
  };
}
