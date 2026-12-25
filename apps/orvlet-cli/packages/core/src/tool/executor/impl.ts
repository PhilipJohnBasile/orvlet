import { repositoryToolEpisode } from "../repository-episode.js";
import type { TraceContext, TurnId } from "@orvlet/contracts";
import { createDenyPermissionBroker } from "../../permission/broker.js";
import type { ToolSchedule } from "../scheduler.js";
import type { ExecutableToolCall, ToolBatchEvent, ToolExecutionResult } from "../types.js";
import { BackgroundTaskTracker } from "./background-tasks.js";
import { pinWorkspaceRealRoot } from "./private-state-permission.js";
import { executeToolBatch, executeToolSchedule } from "./batch-runner.js";
import { executeToolCall } from "./call-runner.js";
import type {
  ToolBatchExecuteOptions,
  ToolExecuteOptions,
  ToolExecutor,
  ToolExecutorDeps,
  ToolExecutorOptions,
} from "./types.js";

export class ToolExecutorImpl implements ToolExecutor {
  private readonly deps: ToolExecutorDeps;
  private readonly backgroundTasks: BackgroundTaskTracker;

  constructor(options: ToolExecutorOptions) {
    this.deps = {
      agentTelemetry: options.agentTelemetry,
      agentTelemetryActorKind: options.agentTelemetryActorKind,
      registry: options.registry,
      permissionService: options.permissionService,
      permissionBroker: options.permissionBroker ?? createDenyPermissionBroker(),
      emitEvent: options.emitEvent,
      enqueueBackgroundTaskNotification: options.enqueueBackgroundTaskNotification,
      shouldEnqueueBackgroundTaskNotification: options.shouldEnqueueBackgroundTaskNotification,
      sessionId: options.sessionId,
      turnId: options.turnId,
      defaultTimeoutMs: options.defaultTimeoutMs ?? 300000,
      permissionTimeoutMs: options.permissionTimeoutMs,
      ...(options.startedFromDispatch === true ? { startedFromDispatch: true } : {}),
      logger: options.logger,
      backgroundTaskControlPort: options.backgroundTaskControlPort,
      executionPort: options.executionPort,
      browserControlPort: options.browserControlPort,
      computerUsePort: options.computerUsePort,
      phoneControlPort: options.phoneControlPort,
      browserDocumentationRoot: options.browserDocumentationRoot,
      fileSystemPort: options.fileSystemPort,
      httpClientPort: options.httpClientPort,
      imageProcessorPort: options.imageProcessorPort,
      pdfDocumentPort: options.pdfDocumentPort,
      videoAnalysisAvailable: options.videoAnalysisAvailable,
      model: options.model,
      embeddedSearchBackend: options.embeddedSearchBackend,
      nativeSearchEnhancementsEnabled: options.nativeSearchEnhancementsEnabled,
      skillPort: options.skillPort,
      subagentPort: options.subagentPort,
      taskCaps: options.taskCaps,
      skillRunPort: options.skillRunPort,
      toolSequencePort: options.toolSequencePort,
      coordinatorResponsePort: options.coordinatorResponsePort,
      workflowSubmitPort: options.workflowSubmitPort,
      turnOutputSubmitPort: options.turnOutputSubmitPort,
      workflowEscalatePort: options.workflowEscalatePort,
      artifactStore: options.artifactStore,
      toolOutputIndex: options.toolOutputIndex,
      automationPort: options.automationPort,
      sessionSearchPort: options.sessionSearchPort,
      reviewCommentResolvePort: options.reviewCommentResolvePort,
      userTerminalPort: options.userTerminalPort,
      knowledgeSearchPort: options.knowledgeSearchPort,
      githubReferencePort: options.githubReferencePort,
      googleWorkspacePort: options.googleWorkspacePort,
      codeMapPort: options.codeMapPort,
      engineBuildPort: options.engineBuildPort,
      motionPort: options.motionPort,
      imageGenerationPort: options.imageGenerationPort,
      mediaGenerationPort: options.mediaGenerationPort,
      askAdvisorPort: options.askAdvisorPort,
      computerUseGroundingModelPort: options.computerUseGroundingModelPort,
      scamReviewVisionPort: options.scamReviewVisionPort,
      teamElectionProbePort: options.teamElectionProbePort,
      toolCallReviewPort: options.toolCallReviewPort,
      contextRewindPort: options.contextRewindPort,
      contextUsagePort: options.contextUsagePort,
      agentDataPort: options.agentDataPort,
      webSearchBackendPort: options.webSearchBackendPort,
      webSearchPreference: options.webSearchPreference,
      suggestedTaskPort: options.suggestedTaskPort,
      appControlPort: options.appControlPort,
      modelCouncilPort: options.modelCouncilPort,
      htmlPreviewPort: options.htmlPreviewPort,
      sessionStore: options.sessionStore,
      sessionModePort: options.sessionModePort,
      workflowPort: options.workflowPort,
      dynamicWorkflowRunPort: options.dynamicWorkflowRunPort,
      dynamicWorkflowSnippetPort: options.dynamicWorkflowSnippetPort,
      modelCatalogPort: options.modelCatalogPort,
      runtimeTaskRegistry: options.runtimeTaskRegistry,
      modelsClassifyBackend: options.modelsClassifyBackend,
      readFileState: options.readFileState ?? new Map(),
      subagentBackgroundBashMaxMs: options.subagentBackgroundBashMaxMs,
      bashShellSelection: options.bashShellSelection,
      getBashShellSelection: options.getBashShellSelection,
      getWorkingDirectory: options.getWorkingDirectory ?? (() => options.workingDirectory ?? "."),
      setWorkingDirectory: options.setWorkingDirectory,
      getWorkspaceRoot:
        options.getWorkspaceRoot ??
        (() =>
          options.workspaceRoot ??
          options.getWorkingDirectory?.() ??
          options.workingDirectory ??
          "."),
      workspaceIdentity: options.workspaceIdentity,
      teamWorkspaceIdentity: options.teamWorkspaceIdentity,
      remoteSessionId: options.remoteSessionId,
      clientMode: options.clientMode,
      deliveryKind: options.deliveryKind,
      getMemoryRoot: options.getMemoryRoot,
      externalDirectoryExemptions: options.externalDirectoryExemptions,
      runtimeScope: options.runtimeScope ?? "main",
      ...(options.attendedSubagent ? { attendedSubagent: true } : {}),
      ...(options.markUntrustedWebContent ? { markUntrustedWebContent: true } : {}),
      ...(options.promptInjectionOnDetection
        ? { promptInjectionOnDetection: options.promptInjectionOnDetection }
        : {}),
      ...(options.gitAgentPolicy ? { gitAgentPolicy: options.gitAgentPolicy } : {}),
      traceContext: options.traceContext,
      getMode: options.getMode ?? (() => options.mode ?? "build"),
      maxConcurrency: options.maxConcurrency ?? 10,
      hookRunner: options.hookRunner,
      shellPolicyReview: options.shellPolicyReview,
      ...(options.deniedActions ? { deniedActions: options.deniedActions } : {}),
      ...(options.deferredTools ? { deferredTools: options.deferredTools } : {}),
      ...(options.evidenceLedger ? { evidenceLedger: options.evidenceLedger } : {}),
      ...(options.getBackgroundSignal ? { getBackgroundSignal: options.getBackgroundSignal } : {}),
      ...(options.mcpBackgroundCalls ? { mcpBackgroundCalls: options.mcpBackgroundCalls } : {}),
      ...(options.mcpAutoBackgroundMs !== undefined ? { mcpAutoBackgroundMs: options.mcpAutoBackgroundMs } : {}),
    };
    this.backgroundTasks = new BackgroundTaskTracker(this.deps);
    // Pins the workspace folder's real path before any tool runs (specs/tool-approvals.md).
    void pinWorkspaceRealRoot(this.deps).catch(() => undefined);
  }

  execute(
    toolCall: ExecutableToolCall,
    options?: ToolExecuteOptions,
  ): Promise<ToolExecutionResult> {
    return executeToolCall(this.deps, this.backgroundTasks, toolCall, options, repositoryToolEpisode(this)?.bind(options?.traceContext));
  }

  trackExternalBackgroundTask(
    toolCall: ExecutableToolCall,
    output: Record<string, unknown>,
    traceContext: TraceContext,
    turnId?: TurnId,
  ): Promise<void> {
    // and submit the same path tracker; the same example trackBackgroundTask: resume the Heavy Arms
    // According to the structure equal to the tool startup route, the two routes cannot be moved (see the note in the ToolExecutor interface).
    return this.backgroundTasks.trackBackgroundTask(toolCall, output, traceContext, turnId);
  }

  executeBatch(
    toolCalls: ExecutableToolCall[],
    options?: ToolBatchExecuteOptions,
  ): Promise<ToolExecutionResult[]> {
    return executeToolBatch(
      this.deps,
      (toolCall, executeOptions) => {
        return this.execute(toolCall, executeOptions);
      },
      toolCalls,
      options,
    );
  }

  async *executeSchedule(
    toolCalls: ExecutableToolCall[],
    schedule: ToolSchedule,
    options?: ToolBatchExecuteOptions,
  ): AsyncGenerator<ToolBatchEvent, ToolExecutionResult[], void> {
    return yield* executeToolSchedule(
      this.deps,
      (batchToolCalls, batchOptions) => this.executeBatch(batchToolCalls, batchOptions),
      toolCalls,
      schedule,
      options,
    );
  }
}

export function createToolExecutor(options: ToolExecutorOptions): ToolExecutor {
  return new ToolExecutorImpl(options);
}
