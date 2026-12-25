import { REQUEST_PERMISSIONS_TOOL_NAME, REQUEST_SECRET_TOOL_NAME, type TraceContext } from "@orvlet/contracts";
import type { TurnSandboxGrants } from "@orvlet/shared/command-sandbox-escalation";
import { createSandboxEscalationApprovalPort } from "./sandbox-escalation-approval.js";
import type { ToolExecutionContext } from "../types.js";
import { createNetworkAccessApprovalPort } from "./network-access-approval.js";
import { createMcpElicitationHandler } from "./mcp-elicitation.js";
import { createPeerToolDenyCheck } from "./peer-tool-permission.js";
import { createToolModelStatusSink, withDefaultToolModelStatusSink } from "./model-status-sink.js";
import { resolveEmbeddedSearchBranchCapability } from "../../embedded-search/capability.js";
import { createNestedToolCallPort } from "./nested-tool-calls.js";
import type { ToolCallHandler } from "./call-runner-contracts.js";

export interface AdmittedToolContextOptions {
  /** Call-private exact-value projection for display and approval fields (row 3241). */
  projectSecretData?: ToolExecutionContext["projectSecretData"];
  /** Call-private Bash output mask factory; never exposed on requests or events. */
  secretOutputMask?: ToolExecutionContext["secretOutputMask"];
}

export function createAdmittedToolContext(
  handler: ToolCallHandler,
  contextOptions: AdmittedToolContextOptions = {},
): ToolExecutionContext {
  const projectSecretData = contextOptions.projectSecretData ?? (<T,>(value: T): T => value);
  const {
    deps,
    canonicalToolCall,
    options,
    telemetry,
    model,
    entry,
    traceContext,
    traceId,
    turnId,
    executeNested,
    permissionRuleId,
    workflowActorsFullAccess,
    externalDirectoryAccess,
    deadline,
    executionAbortController,
    emitEvent,
    state,
  } = handler;
    const bashShellSelection = deps.getBashShellSelection?.() ?? deps.bashShellSelection;
    const embeddedSearchDecision = resolveEmbeddedSearchBranchCapability({
      bashAvailable: deps.registry.has("Bash"),
    });
    return {
      toolCallId: canonicalToolCall.id,
      telemetry,
      automationTurn: options?.automationTurn,
      traceContext,
      traceId,
      spanId: traceContext.spanId,
      parentSpanId: traceContext.parentSpanId,
      abortSignal: executionAbortController.signal,
      backgroundTaskControlPort: deps.backgroundTaskControlPort,
      emitEvent,
      executionPort: deps.executionPort,
      ...(contextOptions.projectSecretData
        ? { projectSecretData: contextOptions.projectSecretData }
        : {}),
      ...(contextOptions.secretOutputMask
        ? { secretOutputMask: contextOptions.secretOutputMask }
        : {}),
      ...(deps.enqueueBackgroundTaskNotification
        ? {
            enqueueTaskNotification: (notification: {
              taskId?: string;
              text: string;
              toolName: string;
              traceContext: TraceContext;
            }) => {
              deps.enqueueBackgroundTaskNotification?.(notification);
            },
          }
        : {}),
      browserControlPort: deps.browserControlPort,
      computerUsePort: deps.computerUsePort,
      phoneControlPort: deps.phoneControlPort,
      browserDocumentationRoot: deps.browserDocumentationRoot,
      fileSystemPort: deps.fileSystemPort,
      httpClientPort: deps.httpClientPort,
      imageProcessorPort: deps.imageProcessorPort,
      pdfDocumentPort: deps.pdfDocumentPort,
      videoAnalysisAvailable: deps.videoAnalysisAvailable,
      // The model request within the tool default sends the state event to the session: deadline Suspension and driver It is based on this flow.
      model: withDefaultToolModelStatusSink(
        model,
        createToolModelStatusSink({ emitEvent, sessionId: deps.sessionId, turnId, traceId }),
      ),
      subagentModelOverride: options?.subagentModelOverride,
      embeddedSearch: {
        ...(deps.embeddedSearchBackend ? { backend: deps.embeddedSearchBackend } : {}),
        enabled: embeddedSearchDecision?.useEmbeddedSearchBranch ?? false,
        ...(deps.nativeSearchEnhancementsEnabled === false ? { findAndGrepEnabled: false } : {}),
      },
      skillPort: deps.skillPort,
      subagentPort: deps.subagentPort,
      taskCaps: deps.taskCaps,
      skillRunPort: deps.skillRunPort,
      verifyReadContent: handler.sequence?.verifyReadContent,
      coordinatorResponsePort: deps.coordinatorResponsePort,
      workflowSubmitPort: deps.workflowSubmitPort,
      turnOutputSubmitPort: deps.turnOutputSubmitPort,
      workflowEscalatePort: deps.workflowEscalatePort,
      artifactStore: deps.artifactStore,
      automationPort: deps.automationPort,
      sessionSearchPort: deps.sessionSearchPort,
      reviewCommentResolvePort: deps.reviewCommentResolvePort,
      userTerminalPort: deps.userTerminalPort,
      knowledgeSearchPort: deps.knowledgeSearchPort,
      githubReferencePort: deps.githubReferencePort,
      googleWorkspacePort: deps.googleWorkspacePort,
      codeMapPort: deps.codeMapPort,
      engineBuildPort: deps.engineBuildPort,
      motionPort: deps.motionPort,
      isPeerToolDenied: createPeerToolDenyCheck(deps),
      imageGenerationPort: deps.imageGenerationPort,
      mediaGenerationPort: deps.mediaGenerationPort,
      askAdvisorPort: deps.askAdvisorPort,
      computerUseGroundingModelPort: deps.computerUseGroundingModelPort,
      scamReviewVisionPort: deps.scamReviewVisionPort,
      teamElectionProbePort: deps.teamElectionProbePort,
      contextRewindPort: deps.contextRewindPort,
      contextUsagePort: deps.contextUsagePort,
      agentDataPort: deps.agentDataPort,
      webSearchBackendPort: deps.webSearchBackendPort,
      webSearchPreference: deps.webSearchPreference,
      suggestedTaskPort: deps.suggestedTaskPort,
      appControlPort: deps.appControlPort,
      modelCouncilPort: deps.modelCouncilPort,
      htmlPreviewPort: deps.htmlPreviewPort,
      sessionStore: deps.sessionStore,
      sessionModePort: deps.sessionModePort,
      workflowPort: deps.workflowPort,
      dynamicWorkflowRunPort: deps.dynamicWorkflowRunPort,
      dynamicWorkflowSnippetPort: deps.dynamicWorkflowSnippetPort,
      modelCatalogPort: deps.modelCatalogPort,
      runtimeTaskRegistry: deps.runtimeTaskRegistry,
      readFileState: deps.readFileState,
      recordReadFileStateMetadata: (metadata) => {
        state.readFileStateMetadata = metadata;
      },
      recordSkillTelemetryMetadata: (metadata) => {
        state.skillTelemetryMetadata = metadata;
      },
      bashShellSelection,
      setWorkingDirectory: deps.setWorkingDirectory,
      workingDirectory: deps.getWorkingDirectory(),
      workspaceRoot: deps.getWorkspaceRoot(),
      workspaceIdentity: deps.workspaceIdentity,
      // The team board key: the task's identity, else its workspace root (stable across a cd).
      teamWorkspaceIdentity: deps.teamWorkspaceIdentity?.trim() || deps.getWorkspaceRoot(),
      ...(permissionRuleId ? { permissionRuleId } : {}),
      ...(workflowActorsFullAccess ? { workflowActorsFullAccess } : {}),
      ...(externalDirectoryAccess ? { externalDirectoryAccess } : {}),
      ...(canonicalToolCall.name === "Bash"
        ? {
            networkAccessApproval: createNetworkAccessApprovalPort(
              deps,
              canonicalToolCall,
              traceContext,
              projectSecretData,
            ),
          }
        : {}),
      ...(deps.gitAgentPolicy ? { gitAgentPolicy: deps.gitAgentPolicy } : {}),
      // MCP server elicitation requests during this call (specs/mcp-elicitation.md), asked in this task.
      ...(entry.metadata.mcpPresentation || canonicalToolCall.name === REQUEST_SECRET_TOOL_NAME
        ? {
            mcpElicitation: {
              taskKey: String(deps.sessionId),
              handler: createMcpElicitationHandler(deps, canonicalToolCall, traceContext),
            },
          }
        : {}),
      // Turn grants and one-time sandbox asks (specs/request-permissions-tool.md).
      ...(canonicalToolCall.name === "Bash" || canonicalToolCall.name === REQUEST_PERMISSIONS_TOOL_NAME
        ? {
            sandboxEscalationApproval: createSandboxEscalationApprovalPort(
              deps,
              canonicalToolCall,
              traceContext,
              projectSecretData,
            ),
            ...(deps.permissionService.turnSandboxGrants(turnId)
              ? { turnSandboxGrants: deps.permissionService.turnSandboxGrants(turnId) }
              : {}),
            ...(turnId
              ? {
                  grantTurnSandbox: (grants: TurnSandboxGrants) =>
                    deps.permissionService.grantTurnSandbox(turnId, grants),
                }
              : {}),
          }
        : {}),
      ...(deps.getBackgroundSignal?.() ? { backgroundSignal: deps.getBackgroundSignal() } : {}),
      // The registry serves both a user's Send now (Join) and the automatic move after the threshold (row 1794).
      ...(deps.mcpBackgroundCalls ? { mcpBackgroundCalls: deps.mcpBackgroundCalls } : {}),
      ...(deps.mcpAutoBackgroundMs !== undefined ? { mcpAutoBackgroundMs: deps.mcpAutoBackgroundMs } : {}),
      remoteSessionId: deps.remoteSessionId,
      clientMode: deps.clientMode,
      deliveryKind: deps.deliveryKind,
      memoryRoot: deps.getMemoryRoot?.(),
      runtimeScope: deps.runtimeScope,
      // The tools the model actually has in this step, when the caller knows them.
      providerVisibleToolNames: options?.offeredToolNames
        ? [...options.offeredToolNames]
        : deps.registry
            .list()
            .filter((name) => deps.registry.getMetadata(name)?.providerVisible !== false),
      // RunCode: the program's tool calls come back through this executor with this call's
      // offered tools (specs/programmatic-tool-calling.md).
      ...(entry.metadata.invokesTools === true && deps.modelsClassifyBackend
        ? { modelsClassifyBackend: deps.modelsClassifyBackend }
        : {}),
      ...(entry.metadata.invokesTools === true
        ? {
            nestedToolCalls: createNestedToolCallPort({
              deps,
              parentToolCallId: canonicalToolCall.id,
              offeredToolNames: options?.offeredToolNames,
              deadline,
              parentSignal: executionAbortController.signal,
              model,
              traceContext,
              options,
              execute: (call, callOptions) =>
                executeNested(call, callOptions),
              ...(entry.metadata.nestedToolSelection
                ? { selection: entry.metadata.nestedToolSelection }
                : {}),
            }),
          }
        : {}),
      sessionId: deps.sessionId,
      turnId,
    };
}
