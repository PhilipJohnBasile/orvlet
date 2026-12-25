import { ICollabInboxService } from "@orvlet/services/collab-inbox/collabInbox";
import { IBroadcastService } from "@orvlet/services/broadcast/broadcast";
import { IClientConfigService } from "@orvlet/services/client-config/clientConfig";
import { ICommandsService } from "@orvlet/services/commands/commands";
import { ICredentialService } from "@orvlet/services/credential/credential";
import { IFileService } from "@orvlet/services/file/file";
import { IFileWatcherService } from "@orvlet/services/fileWatcher/fileWatcher";
import { IGitCheckpointService } from "@orvlet/services/git/gitCheckpoint";
import { IGitService } from "@orvlet/services/git/git";
import { IHooksService } from "@orvlet/services/hooks/hooks";
import { IMcpSyncService } from "@orvlet/services/mcp-sync/mcpSync";
import { IMemoryService } from "@orvlet/services/memory/memory";
import {
  IModelSelectionService,
  IProviderSettingsService,
} from "@orvlet/services/model-provider/providerFacadeServices";
import { IPluginManagementService } from "@orvlet/services/plugins/pluginManagement";
import { IPluginsService } from "@orvlet/services/plugins/plugins";
import { IPluginSyncService } from "@orvlet/services/plugin-sync/pluginSync";
import {
  IPromptAttachmentTransferService,
} from "@orvlet/services/prompt-attachment-transfer/promptAttachmentTransfer";
import { ISettingService } from "@orvlet/services/setting/setting";
import { ISettingsSyncService } from "@orvlet/services/settings-sync/settingsSync";
import { ISkillsService } from "@orvlet/services/skills/skills";
import { ISkillSyncService } from "@orvlet/services/skill-sync/skillSync";
import { ISubagentsService } from "@orvlet/services/subagents/subagents";
import { ISystemService } from "@orvlet/services/system/system";
import { IConfigInheritanceService } from "@orvlet/services/config-inheritance/configInheritance";
import { ITerminalService } from "@orvlet/services/terminal/terminal";
import { IUsageStatsService } from "@orvlet/services/usage-stats/usageStats";
import { IDocumentComparisonService } from "@orvlet/services/document-comparison/documentComparison";
import { IProjectBriefingService } from "@orvlet/services/project-briefing/projectBriefing";
import { IReplayService } from "@orvlet/services/replay/replay";
import {
  IWorkspaceDependenciesManagedRuntimeService,
} from "@orvlet/services/workspace-dependencies/contract";
import { IWalkthroughService } from "@orvlet/services/walkthrough/walkthrough";
import { ITaskOutputService } from "@orvlet/services/task-outputs/taskOutputs";
import { IArtifactService } from "@orvlet/services/artifacts/artifact";
import { IReviewCommentService } from "@orvlet/services/reviewComments/reviewComments";
import { IMediaPreviewService } from "@orvlet/services/media-preview/mediaPreview";
import { IMediaCreationService } from "@orvlet/services/media-creation/mediaCreation";
import { IMediaFinishingService } from "@orvlet/services/media-finishing/finishing";
import { IVideoProjectService } from "@orvlet/services/video-projects/videoProjects";
import { IVideoStoryboardService } from "@orvlet/services/video-storyboards/videoStoryboards";
import { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import { IOrvletSessionService } from "@orvlet/services/orvlet-session/orvletSession";
import { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import { ServiceCollection } from "@orvlet/services/collection";
import type { IServiceAccessor } from "@orvlet/services/accessor";
import { createBroadcastService } from "@orvlet/services/broadcast/broadcastService";
import { resolveGitAgentPolicy } from "@orvlet/shared/git-agent-policy";
import {
  createCredentialService,
  createRendererCredentialService,
} from "@orvlet/services/credential/credentialService";
import type { CredentialEncryptionPort } from "@orvlet/services/credential/credentialEncryption";
import {
  createHostApiNetworkTransport,
  hostProxyExtrasFromSettings,
} from "@orvlet/services/providers/api/nodeApiNetwork";
import { createMemoryService } from "@orvlet/services/memory/memoryService";
import { createServiceLogger } from "@orvlet/services/logger/serviceLogger";
import { createSettingService } from "@orvlet/services/setting/settingService";
import { createSettingsSyncService } from "@orvlet/services/settings-sync/settingsSyncService";
import { createSubagentsService } from "@orvlet/services/subagents/subagentsService";
import { createUsageStatsService } from "@orvlet/services/usage-stats/usageStatsService";
import { registerHostApiNetworkTransportForDispose } from "@orvlet/services/node";
import {
  DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY,
  type OrvletSessionRuntimePreferencesResult,
} from "@orvlet/shared/orvlet-protocol";
import { memoryRuntimePreferencesFromSettings } from "@orvlet/shared/memory-runtime-preferences";
import { resolveAskUserQuestionAutoResolutionEnabled } from "@orvlet/shared/app-runtime-preferences";
import { assertLegacyRemoteWorkspaceRpcContract } from "./legacyRemoteWorkspaceRpcContract.js";
import {
  createRemoteProviderProvisioningExecutorFromWorkspace,
  registerRemoteProviderProvisioningExecutor,
} from "./remoteProviderProvisioningService.js";

const runtimePreferencesLogger = createServiceLogger("remote-runtime-preferences");

export function createRemoteWorkspaceServiceCollection(params: {
  credentialEncryption?: CredentialEncryptionPort;
  clientConfigService: IClientConfigService;
  connectionServices: IServiceAccessor;
  admitRemoteTaskMove?: (params: import("@orvlet/shared/task-workspace-move").TaskWorkspaceMoveParams) => { assertCurrent(): void };
  sourceServices?: ServiceCollection;
  parentPort: Parameters<typeof createBroadcastService>[0];
  createReportingRemoteOrvletTaskService: <T extends object>(service: T) => T;
  createRemotePromptAttachmentTaskService: <T extends object>(service: T) => T;
  createRemotePromptAttachmentSessionService: <T extends object>(service: T) => T;
  promptAttachmentTransferService: IPromptAttachmentTransferService;
  runtimePreferencesBridge: {
    onError: (error: unknown) => void;
  };
}): ServiceCollection {
  assertLegacyRemoteWorkspaceRpcContract(params.connectionServices);
  const localSettingService = createSettingService();
  const localCredentialService = createRendererCredentialService(createCredentialService({
    encryption: params.credentialEncryption,
  }));
  const hostApiNetworkTransport = createHostApiNetworkTransport(async () => {
    const settings = await localSettingService.get();
    return {
      httpProxy: settings.httpProxy,
      noProxy: settings.httpProxyNoProxy,
      caCertPath: settings.httpProxyCaCertPath,
      ...hostProxyExtrasFromSettings(settings),
    };
  });
  const localBroadcastService = createBroadcastService(params.parentPort);
  const reportingRemoteOrvletTaskService = params.createReportingRemoteOrvletTaskService(
    new Proxy(params.connectionServices.orvletTaskService, {
      get(service, property, receiver) {
        if (property === "moveTasksWorkspace") {
          return async () => {
            throw new Error("Remote and cross-environment tasks cannot be moved to another project.");
          };
        }
        if (property !== "moveTaskWorkspace") return Reflect.get(service, property, receiver);
        return async (request: Parameters<IOrvletTaskService["moveTaskWorkspace"]>[0]) => {
          if (!params.admitRemoteTaskMove) throw new Error("This Host cannot validate remote move leases.");
          const admission = params.admitRemoteTaskMove(request);
          admission.assertCurrent();
          const result = await service.moveTaskWorkspace(request);
          admission.assertCurrent();
          return result;
        };
      },
    }),
  );
  // The remote replayable mirror publishes a user message within the reporting wrapper;
  // The wrapper must be packed outside reporting, to ensure the mirror and the prompt actually sent to the remote agent use the same remote route.
  const remoteOrvletTaskService = params.createRemotePromptAttachmentTaskService(
    reportingRemoteOrvletTaskService,
  );
  const remoteOrvletSessionService = params.createRemotePromptAttachmentSessionService(
    params.connectionServices.orvletSessionService,
  );
  const remoteProviderProvisioningService =
    createRemoteProviderProvisioningExecutorFromWorkspace(params);

  // The desktop-attached remote agent runs remotely, but app-global authority is still
  // desktop shared Host. The narrowed runtime-preferences request goes back through the original route, avoiding the remote reading your own settings.
  const { onError } = params.runtimePreferencesBridge;
  params.connectionServices.orvletAgentService.onDynamicSessionRuntimePreferencesRequest()(
    (request) => {
      const startedAt = Date.now();
      const requestContext = {
        event: "orvlet_protocol.runtime_preferences.host_request_received",
        module: "desktop.host.remote_workspace",
        requestId: request.requestId,
        scope: request.scope,
        sessionId: request.sessionId,
      };
      // Diagnosis: an agent-side timeout only indicates no response was received; here we record whether the Host received the request,
      // "Received but no response" distinguishes transport pack and settings read.
      runtimePreferencesLogger.info(
        undefined,
        "runtime preferences host request received",
        requestContext,
      );
      void (async () => {
        const trackStage = <T>(stage: string, promise: Promise<T>): Promise<T> => {
          const stageStartedAt = Date.now();
          return promise.then(
            (value) => {
              runtimePreferencesLogger.debug(
                undefined,
                "runtime preferences host stage completed",
                {
                  ...requestContext,
                  durationMs: Math.max(0, Date.now() - stageStartedAt),
                  stage,
                },
              );
              return value;
            },
            (error: unknown) => {
              runtimePreferencesLogger.warn(undefined, "runtime preferences host stage failed", {
                ...requestContext,
                durationMs: Math.max(0, Date.now() - stageStartedAt),
                error: error instanceof Error ? error.message : String(error),
                stage,
              });
              throw error;
            },
          );
        };
        let resolution:
          | { status: "resolved"; preferences: OrvletSessionRuntimePreferencesResult }
          | { status: "failed"; message: string };
        try {
          // Same source as local Host: a fixed budget does not depend on the configuration gateway, and the remote/phone preference response is no longer a series of network waits.
          const settings = await trackStage("settings", localSettingService.get());
          const modelContextBudgetStrategy = DEFAULT_ORVLET_MODEL_CONTEXT_BUDGET_STRATEGY;
          resolution = {
            status: "resolved",
            preferences: {
              askUserQuestionAutoResolutionEnabled:
                resolveAskUserQuestionAutoResolutionEnabled(settings.askUserQuestionAutoResolutionEnabled),
              nativeSearchEnhancementsEnabled: settings.nativeSearchEnhancementsEnabled !== false,
              autoCompactThresholdPercent: settings.autoCompactThresholdPercent,
              autoCompactStrategy: settings.autoCompactStrategy,
              ...(settings.systemPromptProfile && settings.systemPromptProfile !== "frontier-full"
                ? { systemPromptProfile: settings.systemPromptProfile }
                : {}),
              attachmentTokenBudget: settings.attachmentTokenBudget,
              contextHandoffMaxChars: settings.contextHandoffMaxChars,
              // Derived exactly as the local Host does (specs/memory-auto-recall.md).
              ...memoryRuntimePreferencesFromSettings(settings),
              historyPersistence: settings.historyPersistence ?? "save-all",
              secureWipeOnDelete: settings.secureWipeOnDelete === true,
              modelContextBudgetStrategy,
              // This Host's own Settings → Git rule (specs/git-agent-policy.md).
              gitAgentPolicy: resolveGitAgentPolicy(settings.gitWorkflow),
            },
          };
        } catch (error) {
          resolution = {
            status: "failed",
            message: error instanceof Error ? error.message : String(error),
          };
          runtimePreferencesLogger.warn(undefined, "runtime preferences host resolution failed", {
            ...requestContext,
            durationMs: Math.max(0, Date.now() - startedAt),
            error: resolution.message,
          });
        }
        // Only read settings for failure code -32603; send the failure to the final onError record; the same request cannot be retried.
        await params.connectionServices.orvletAgentService.respondSessionRuntimePreferences({
          requestId: request.requestId,
          resolution,
        });
        runtimePreferencesLogger.info(undefined, "runtime preferences host response sent", {
          ...requestContext,
          durationMs: Math.max(0, Date.now() - startedAt),
          resolutionStatus: resolution.status,
        });
      })().catch((error: unknown) => {
        runtimePreferencesLogger.warn(undefined, "runtime preferences host response failed", {
          ...requestContext,
          durationMs: Math.max(0, Date.now() - startedAt),
          error: error instanceof Error ? error.message : String(error),
        });
        onError(error);
      });
    },
  );

  // Web remote control of the phone SSH task only when connected to a remote workspace host,
  // There is no table that fuses the `baseServices + remoteServices` layer.
  // So here we complete the local-side channel for the remote workspace host; files and terminals come from the remote agent,
  // Credentials, model providers, and settings sync continue to read the local machine configuration.
  const services = new ServiceCollection()
    .register(IFileService, params.connectionServices.fileService)
    .register(IGitService, params.connectionServices.gitService)
    .register(IGitCheckpointService, params.connectionServices.gitCheckpointService)
    .register(ISystemService, params.connectionServices.systemService)
    // Inherited config lives in the remote file system (specs/config-inheritance.md).
    .register(IConfigInheritanceService, params.connectionServices.configInheritanceService)
    .register(ITerminalService, params.connectionServices.terminalService)
    .register(ISettingService, localSettingService)
    .register(ICredentialService, localCredentialService)
    .register(IBroadcastService, localBroadcastService)
    .register(IOrvletTaskService, remoteOrvletTaskService)
    .register(IOrvletAgentService, params.connectionServices.orvletAgentService)
    .register(IOrvletSessionService, remoteOrvletSessionService)
    .register(IFileWatcherService, params.connectionServices.fileWatcherService)
    // Provider/model facts come from the target environment. The remote workspace chooses and sets a view.
    // It must be read from a distance Registry, cannot continue to show Desktop local Provider.
    .register(IModelSelectionService, params.connectionServices.modelSelectionService)
    .register(IProviderSettingsService, params.connectionServices.providerSettingsService)
    .register(
      IUsageStatsService,
      createUsageStatsService({ orvletAgentService: params.connectionServices.orvletAgentService }),
    )
    .register(IClientConfigService, params.clientConfigService)
    // The Distance workspace The project level skills/plugins/commands Located SSH/Docker The document system.
    // This must be a remote service, so we don’t have to take it workspacePath Go to the directory scan.
    .register(ISkillsService, params.connectionServices.skillsService)
    .register(ISkillSyncService, params.connectionServices.skillSyncService)
    .register(IMcpSyncService, params.connectionServices.mcpSyncService)
    .register(IPluginSyncService, params.connectionServices.pluginSyncService)
    .register(IPluginsService, params.connectionServices.pluginsService)
    // Remote settings page plug-in management must also touch the remote agent (Plug-in directory in the remote file system).
    .register(IPluginManagementService, params.connectionServices.pluginManagementService)
    .register(ICommandsService, params.connectionServices.commandsService)
    .register(ISubagentsService, createSubagentsService({ isDesktopRuntime: true }))
    .register(IHooksService, params.connectionServices.hooksService)
    .register(IMemoryService, createMemoryService())
    .register(
      ISettingsSyncService,
      createSettingsSyncService({ settingService: localSettingService }),
    )
    .register(IPromptAttachmentTransferService, params.promptAttachmentTransferService);
  // Walkthroughs and replays are built by the Host that owns the workspace (specs/task-walkthrough.md,
  // specs/session-replay.md): the remote Host reads its own task's history. Without these, the
  // renderer's remote route had no walkthrough service and the Local Host answered "Session not found".
  if (params.connectionServices.collabInboxService) services.register(ICollabInboxService, params.connectionServices.collabInboxService);
  services.register(IWalkthroughService, params.connectionServices.walkthroughService);
  services.register(IReplayService, params.connectionServices.replayService);
  // Task outputs are derived and stored by the Host that owns the workspace
  // (specs/present-deliverables.md); the renderer's remote route reads them here.
  if (params.connectionServices.taskOutputService) {
    services.register(ITaskOutputService, params.connectionServices.taskOutputService);
  }
  // Media jobs, finishing, and video projects likewise belong to the owning Host.
  // Older remote Hosts may not expose these optional services.
  if (params.connectionServices.mediaCreationService) {
    services.register(IMediaCreationService, params.connectionServices.mediaCreationService);
  }
  if (params.connectionServices.mediaFinishingService) {
    services.register(IMediaFinishingService, params.connectionServices.mediaFinishingService);
  }
  if (params.connectionServices.videoProjectService) {
    services.register(IVideoProjectService, params.connectionServices.videoProjectService);
  }
  if (params.connectionServices.videoStoryboardService) {
    services.register(IVideoStoryboardService, params.connectionServices.videoStoryboardService);
  }
  // Artifact versions and review comments are stored by the Host that owns the workspace
  // (specs/artifacts.md, specs/review-feedback.md); without these the renderer's remote route had
  // no channel and every call failed. An older remote Host without them hides those actions.
  if (params.connectionServices.artifactService) {
    services.register(IArtifactService, params.connectionServices.artifactService);
  }
  if (params.connectionServices.reviewCommentService) {
    services.register(IReviewCommentService, params.connectionServices.reviewCommentService);
  }
  // Media preview: the remote Host's inline preview (at most 8 MiB). Only with
  // ORVLET_REMOTE_MEDIA_RANGE_PREVIEW_ENABLED=1 does a desktop window attachment get the Host's
  // loopback range proxy instead (exposeServicesOnMessagePort).
  if (params.connectionServices.mediaPreviewService) {
    services.register(IMediaPreviewService, params.connectionServices.mediaPreviewService);
  }
  // Move to runner (IRunnerHandoffService) is not the remote Host's: the window Host serves it on
  // SSH connections only (registerRunnerHandoffHostService, specs/cloud-runner-sessions.md).
  // Catch me up is built by the Host that owns the workspace from its own repository
  // (specs/project-briefing.md). Without this the renderer's remote route had no briefing channel and
  // the Local Host answered for the remote path ("This project is not a Git repository.").
  if (params.connectionServices.projectBriefingService) {
    services.register(IProjectBriefingService, params.connectionServices.projectBriefingService);
  }
  // The remote Host reads and compares its own workspace files; preserve old Host compatibility.
  if (params.connectionServices.documentComparisonService) {
    services.register(IDocumentComparisonService, params.connectionServices.documentComparisonService);
  }
  // Settings > Workspace dependencies installs and resets the pinned Node.js/Python runtimes in the
  // data root of the Host that owns the workspace (specs/workspace-dependencies-managed-runtimes-row-1019.md).
  if (params.connectionServices.workspaceDependenciesManagedRuntimeService) {
    services.register(
      IWorkspaceDependenciesManagedRuntimeService,
      params.connectionServices.workspaceDependenciesManagedRuntimeService,
    );
  }
  registerHostApiNetworkTransportForDispose(services, hostApiNetworkTransport);
  registerRemoteProviderProvisioningExecutor(services, remoteProviderProvisioningService);
  return services;
}
