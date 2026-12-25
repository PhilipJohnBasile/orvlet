import { MCP_MILESTONE_PORT } from "@orvlet/shared/mcp-events-publisher";
import { MilestoneHub } from "@orvlet/services/mcp-events";
import { serveMcpMilestonePort } from "./mcpMilestonePort.js";
import { createServerWorkflowHost, exposeServerWorkflowChannel } from "./serverWorkflowHost.js";
import { isManagedFeatureAllowed } from "@orvlet/shared/managed-requirements";
import { loadManagedRequirements } from "@orvlet/shared/managed-requirements-node";
import { createArtifactFileMainBridge } from "./artifactFileMainBridge.js";
import { deliverDurableCronPrompt, ScheduledAdmissionUncertainError } from "./cronContextDelivery.js";
/* eslint-disable max-lines -- The host entry concentrates local/remote service wiring; this lint suppression needs to be carried on the same bridge host to report. */
/* eslint-disable max-lines -- The host process entry centrally maintains local/remote initialization and resource cleanup after the realtime bridge connects; keep the document receipt first. */
/**
 * Host process entry — each window corresponds to an independent host process
 *
 * A window's renderer and phone attach to this host:
 *   Renderer / Mobile ←MessagePort→ Window Host
 *                                      ├─ local services
 *                                      └─ remote connection registry
 *
 * Starting the process:
 * 1. The main process creates this process via Electron `utilityProcess.fork()`
 * 2. The main process sends init-local only once to the initial window host
 * 3. Later remote connections / scoped attachments are all handled by the same host process
 */
import { createRunnerCronRuns } from "./cronRunRunner.js";
import {
  ChannelServer,
  LoggingChannelServer,
  MessagePortProtocol,
  type IChannelServer,
} from "@orvlet/rpc";
import { IClientConfigService } from "@orvlet/services/client-config/clientConfig";
import { ICredentialService } from "@orvlet/services/credential/credential";
import { IFileService } from "@orvlet/services/file/file";
import { IMediaPreviewService } from "@orvlet/services/media-preview/mediaPreview";
import { IModelSelectionService } from "@orvlet/services/model-provider/providerFacadeServices";
import { ISettingService } from "@orvlet/services/setting/setting";
import { IWindowControllerService } from "@orvlet/services/window-controller/windowController";
import { IOrvletAgentService } from "@orvlet/services/orvlet-agent/orvletAgent";
import { IOrvletSessionService } from "@orvlet/services/orvlet-session/orvletSession";
import { IOrvletTaskService } from "@orvlet/services/session/orvletTaskService";
import { IGitService } from "@orvlet/services/git/git";
import { ITerminalService } from "@orvlet/services/terminal/terminal";
import { ServiceCollection } from "@orvlet/services/collection";
import { collectServiceMemoryDiagnostics } from "@orvlet/services/memoryDiagnostics";
import {
  createOrvletAgentConnectionScope,
  type OrvletAgentV4ClientMode,
} from "@orvlet/services/orvlet-agent/orvletAgentConnectionScope";
import { AutomationRepo } from "@orvlet/services/session/automationRepo";
import {
  createHostApiNetworkTransport,
  hostProxyExtrasFromSettings,
} from "@orvlet/services/providers/api/nodeApiNetwork";
import {
  createLocalServices,
  disposeServiceResources,
  disposeServiceResourcesAndWait,
  resolveAutomationRunPrompt,
} from "@orvlet/services/node";
import { createCredentialService } from "@orvlet/services/credential/credentialService";
import { createServiceLogger } from "@orvlet/services/logger/serviceLogger";
import { createSettingService } from "@orvlet/services/setting/settingService";
import { getOrvletDataRootDir } from "@orvlet/services/paths";
import { HostMessageTypes, HostResponseTypes } from "@orvlet/shared/channels";
import { ORVLET_VERSION } from "@orvlet/shared/version";
import { buildRemoteEnvironmentKey } from "@orvlet/shared/remoteEnvironmentKey";
import {
  buildRemoteWorkspaceIdentity,
  isRemoteWorkspaceIdentity,
} from "@orvlet/shared/remote-workspace-identity";
import { formatLogPrefix } from "@orvlet/shared/log-format";
import { formatOrvletHostProcessName } from "@orvlet/shared/process-names";
import { formatZodError, type SessionMessageRemoteRoute, type WindowHostAttachmentScope } from "@orvlet/shared/validation";
import {
  automationProjects,
  parseAutomationRunId,
  type OrvletAutomation,
  type OrvletAutomationRun,
  type OrvletAutomationRunOutcome,
} from "@orvlet/shared/automation-types";
import { resolveWorkspaceKey } from "@orvlet/shared/workspace-key";
import type { ModelSelection } from "@orvlet/shared/model-selection";
import type {
  TaskStreamMirrorableEvent,
  TraceId,
  OrvletPromptAttachment,
  OrvletStreamEvent,
  OrvletTaskMeta,
  OrvletTaskMode,
} from "@orvlet/shared/orvlet-task-types-core";
import { DOT_RESEARCH_AGENT_PROFILE_ID } from "@orvlet/shared/dots";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared/orvlet-agent-policy";
import {
  ORVLET_DYNAMIC_WORKFLOW_MODE_ENV,
  resolveDynamicWorkflowClientConfig,
} from "@orvlet/shared/dynamic-workflow-feature";
import { ORVLET_SSH_KEEPER_ENV, buildSshRemoteHostKey } from "@orvlet/shared/remoteSshHostKey";
import { randomUUID } from "node:crypto";
import { hostname, userInfo } from "node:os";
import { createBrowserControlMainBridge } from "./browserControlMainBridge.js";
import { createBrowserAttentionHostBridge } from "./browserAttentionHostBridge.js";
import { createComputerUseMainBridge } from "./computerUseMainBridge.js";
import { resolveAutomationWebhookSecret } from "./automationWebhookSecretHost.js";
import { resolveAutomationLinearIssues } from "./automationLinearIssuesHost.js";
import { getHostLinearLabelPoll } from "@orvlet/services/node";
import { createCredentialMainBridge } from "./credentialMainBridge.js";
import { createOrvletEngineMainBridge } from "./orvletEngineMainBridge.js";
import { createTrainingAgentMainBridge } from "./trainingAgentMainBridge.js";
import { createHtmlPreviewMainBridge } from "./htmlPreviewMainBridge.js";
import { materializeBrowserRecordingArtifact } from "./browserRecordingArtifactMaterializer.js";
import { createHostDatabaseStartup } from "./hostDatabaseStartup.js";
import {
  parseHostIncomingMessageEvent,
  rejectUnavailableAttachedServicePort,
} from "./hostMessagePortGuard.js";
import { createHostResourceUsageResponder } from "./hostResourceUsage.js";
// remote backend related modules are lazily loaded: ssh2's CJS chain (asn1) breaks after packaging in asar
// a static import would cause the local-mode host process to crash as well.
// Switching to a dynamic import loads it only in remote mode.
import type {
  ConnectOptions,
  DeployLockMode,
  IRemoteBackend,
  RemoteConnection,
  RemoteRuntimeNetworkOptions,
} from "@orvlet/server/remote";
import { createRemoteConnectionProgressContext } from "@orvlet/server/remote/remoteConnectionProgressContext.js";
import type { RemoteTarget } from "@orvlet/shared/remoteTarget";
import { resolveAutomationSubmissionModelSelection } from "./automationModelSelection.js";
import {
  checkCronWorkspaceDirectory,
  checkDotResearchFollowUpTarget,
  checkDotResearchRunnable,
  deliverCronRunPrompt,
  checkIdleTaskRunnable,
  CronRunDeferredError,
  CronRunPermanentSetupError,
  idleTaskRunStopAt,
  readCronRunStoredBinding,
  prepareBaseBranchRunWorkspace,
} from "./cronRunTask.js";
import {
  recordCronRunOutcomeBestEffort,
  settleCronRunTerminalOutcome,
  settleManualDispatchFailureBestEffort,
  startManualClaimHeartbeat,
  matchesCronRunCompletion,
} from "./cronRunLifecycle.js";
import { flushHostE2ECoverage } from "./e2eCoverage.js";
import {
  createPullRequestWatchHost,
  toPublicPullRequestWatchService,
} from "./pullRequestWatchHost.js";
import type {
  PullRequestWatchServiceHandle,
} from "@orvlet/services/pull-request-watch/pullRequestWatchService";
import { resolveDesktopTerminalHostConfig } from "./terminalHostLauncher.js";
import { createDesktopTerminalOsc7577Bridge } from "./terminalOsc7577Bridge.js";
import { IAccountConnectorsService } from "@orvlet/services/account-connectors/accountConnectors";
import { ICalDavService } from "@orvlet/services/caldav/caldav";
import { ICouncilChannelService } from "@orvlet/services/council-channel";
import {
  ICouncilRuntimeHub,
  createLocalHostCouncilChannelService,
  type LocalHostCouncilChannelHandle,
} from "@orvlet/services/council-runtime";
import { INativeRetrievalBridgeService } from "@orvlet/services/retrieval/nativeRetrievalBridgeService";
import { IPullRequestWatchService } from "@orvlet/services/pull-request-watch/pullRequestWatch";
import { IRemoteFilesService } from "@orvlet/services/remote-files/remoteFiles";
import { IRunnerHandoffService } from "@orvlet/services/runner-handoff/runnerHandoff";
import {
  createLocalTaskCheck,
  registerRunnerHandoffHostService,
  runnerHandoffChannelOverride,
} from "./runnerHandoffHost.js";
import { loadDotSettingsFile, resolveDotSettingsFilePath } from "@orvlet/services/dots/dotService";
import { fanOutProjectRuns } from "./cronProjectRuns.js";
import { createRemoteFilesHost, type RemoteFilesHostHandle } from "./remoteFilesHost.js";
import {
  createAccountConnectorsHost,
  type AccountConnectorsHostHandle,
} from "./accountConnectorsHost.js";
import { createCalDavHost, type CalDavHostHandle } from "./calDavHost.js";
import { wrapElectronPort } from "./electronPort.js";
import { createHostLocalRuntimePeers } from "./localRuntimePeers.js";
import { initializeHostApiNetworkTransportOwner } from "./hostInitialization.js";
import {
  createHostRuntimeScalingAdapter,
  type HostRuntimeScalingAdapter,
} from "./hostRuntimeScaling.js";
import { shouldReportHostConsoleError, stringifyHostLogArg } from "./hostLog.js";
import { createHostRemoteWorkspaceProxyState } from "./hostRemoteWorkspaceProxyState.js";
import { startHostMemoryDiagnosticsLog } from "./hostMemoryDiagnosticsLog.js";
import {
  runHostShutdownPhasesParallel,
  type HostShutdownResult,
} from "./hostShutdownPhases.js";
import { createHostUncaughtExceptionHandler } from "./hostUncaughtExceptionGuard.js";
import { createHostWorkspaceTaskTracker } from "./hostWorkspaceTaskTracker.js";
import { createRemotePromptAttachmentTransferService } from "./promptAttachmentTransferService.js";
import {
  createRemoteMediaPreviewProxy,
  type RemoteMediaPreviewProxy,
} from "./remoteMediaPreviewProxy.js";
import {
  createRemotePromptAttachmentSessionService,
  createRemotePromptAttachmentTaskService,
  materializeRemotePromptAttachments,
} from "./remotePromptAttachments.js";
import { getRemoteProviderProvisioningExecutor } from "./remoteProviderProvisioningService.js";
import { createRemoteWorkspaceServiceCollection } from "./remoteWorkspaceServiceCollection.js";
import { resolveRpcLogLevel } from "./rpcLogLevel.js";
import { createTaskRealtimeBridgeForHostInit } from "./taskRealtimeBridge.js";
import { createWindowHostAttachmentRegistry } from "./windowHostAttachmentRegistry.js";
import { createTaskWindowReadOnlyLeaseChannelServer } from "./taskWindowReadOnlyLease.js";
import { createWindowHostControllerRuntime } from "./windowHostControllerService.js";
import { lookupTaskWindow } from "./taskWindowLookup.js";
import {
  createWindowRemoteConnectionRegistry,
  type WindowRemoteConnectionCloseEvent,
  type WindowRemoteConnectionHandle,
} from "./windowRemoteConnectionRegistry.js";
import { guardProcessOutputStreams } from "@orvlet/shared/stdio-stream-guard";
import { installOfflineGuardForProcess } from "@orvlet/shared/offline-guard";

// Main may close the Host's stdout/stderr pipes first (shutdown, a crashed reader). A later EPIPE
// must not become an uncaught exception: the closed stream turns into a no-op sink instead.
guardProcessOutputStreams({ stdout: process.stdout, stderr: process.stderr });
// Work offline (specs/offline-mode.md): this Host follows the desktop settings file; Main passes the
// current state in the environment until the first read.
void installOfflineGuardForProcess("host");

type RemoteBackendHostConnection = RemoteConnection & {
  backend: IRemoteBackend;
};
type HostRemoteConnection = RemoteBackendHostConnection;
interface HostRemoteConnectionCapabilities {
  browserRecordingUploader?: Pick<IRemoteBackend, "upload">;
  remoteMediaPreviewFactory?: (
    scope: Extract<WindowHostAttachmentScope, { kind: "remote" }>,
  ) => RemoteMediaPreviewProxy;
}

let activeRemoteMediaRequests = 0;
const hostRemoteMediaRequestLimiter = {
  tryAcquire: () => {
    if (activeRemoteMediaRequests >= 4) return false;
    activeRemoteMediaRequests += 1;
    return true;
  },
  release: () => {
    activeRemoteMediaRequests = Math.max(0, activeRemoteMediaRequests - 1);
  },
  getState: () => ({ active: activeRemoteMediaRequests, limit: 4 }),
};
// Opt-in: the proxy hands out http://127.0.0.1 URLs, which the renderer's media-src policy
// (orvlet-media:, blob:, data:) does not allow, so a remote file previews inline from the remote
// Host instead (specs/ssh-remote-workspaces.md, "Route contract").
const remoteMediaRangePreviewEnabled =
  process.env["ORVLET_REMOTE_MEDIA_RANGE_PREVIEW_ENABLED"] === "1";

type RemoteAssetDirs = Pick<
  ConnectOptions,
  "localAssetReleaseDir" | "remoteNodeRuntimeCacheDir" | "remoteNodeRuntimeDistBaseUrl"
>;

const { parentPort } = process;
const credentialMainBridge = createCredentialMainBridge({
  postToMain: (message) => parentPort.postMessage(message),
});
// Orvlet Engine (specs/orvlet-engine.md): Main owns the engine; this Host asks it over a private channel.
const orvletEngineMainBridge = createOrvletEngineMainBridge({
  postToMain: (message) => parentPort.postMessage(message),
});

// Model Studio training (row 2814): the agent plans and starts jobs through Main.
const trainingAgentMainBridge = createTrainingAgentMainBridge({ postToMain: (message) => parentPort.postMessage(message) });
// Visual replies html_preview (specs/visual-replies.md, WS-1C): offscreen sandboxed render through Main.
const htmlPreviewMainBridge = createHtmlPreviewMainBridge({ postToMain: (message) => parentPort.postMessage(message) });

// Process recovery UX optimization: the host still comes up as the utilityProcess shell Electron Helper,
// Based on the main entry window label, set a stable orvlet-* title to facilitate filtering in the system process list.
process.title = formatOrvletHostProcessName(process.env["ORVLET_PROCESS_LABEL"]);

type HostLogLevel = "info" | "warn" | "error";

interface PendingLocalMediaPreviewPathAuthorization {
  resolve: (path: string) => void;
  reject: (error: Error) => void;
}

const pendingLocalMediaPreviewPathAuthorizations = new Map<
  string,
  PendingLocalMediaPreviewPathAuthorization
>();

const artifactFileMainBridge = createArtifactFileMainBridge(message => parentPort.postMessage(message));
// One agent runtime per local project across main windows (specs/desktop-windows.md).
const localRuntimePeers = createHostLocalRuntimePeers({
  postToMain: (message) => parentPort.postMessage(message),
  log: (message, details) => logger.info(message, details),
});

function authorizeLocalMediaPreviewPath(path: string): Promise<string> {
  if (!parentPort) {
    return Promise.reject(new Error("parentPort unavailable"));
  }
  const requestId = randomUUID();
  return new Promise<string>((resolve, reject) => {
    pendingLocalMediaPreviewPathAuthorizations.set(requestId, { resolve, reject });
    try {
      parentPort.postMessage({
        type: HostResponseTypes.LocalMediaPreviewPathAuthorizeRequest,
        requestId,
        path,
      });
    } catch (error) {
      pendingLocalMediaPreviewPathAuthorizations.delete(requestId);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// browser-use host↔main bridge: forwards the browser agent's commands through parentPort to main (WebContentsView+CDP).
// parentPort should always exist (it shouldn't be missing in the host process); if postToMain fails, the bridge returns backend_unavailable to itself.
const browserControlMainBridge = createBrowserControlMainBridge({
  postToMain: (message) => {
    if (!parentPort) {
      throw new Error("parentPort unavailable");
    }
    parentPort.postMessage(message);
  },
  materializeRecording: (input) => {
    let remoteBackend: Pick<IRemoteBackend, "upload"> | undefined;
    if (input.remoteSessionId) {
      const workspaceIdentity = input.workspaceIdentity;
      if (!workspaceIdentity?.trim()) {
        throw new Error("remote Browser recording materialization requires workspaceIdentity");
      }
      // After the Window Host process is rebuilt, multiple remote connections can be held at the same time at the old process level
      // remoteConnection is per-session; the uploader must be fully scoped from the registry authority entry.
      remoteBackend = windowRemoteConnectionRegistry.resolveScopedCapabilities({
        kind: "remote",
        remoteSessionId: input.remoteSessionId,
        workspacePath: input.workspacePath,
        workspaceIdentity,
      })?.browserRecordingUploader;
    }
    return materializeBrowserRecordingArtifact({
      ...input,
      ...(remoteBackend ? { remoteBackend } : {}),
    });
  },
});

// Supervised browser sessions (specs/browser-use.md, "Attention supervision (row 1531)"): the
// Local Host owner of enrollment, pause/resume and attention leases. Main sends trusted
// attention signals and the user's deliberate controls; state reports go back to Main.
const browserAttentionHostBridge = createBrowserAttentionHostBridge({
  postToMain: (message) => {
    if (!parentPort) {
      throw new Error("parentPort unavailable");
    }
    parentPort.postMessage(message);
  },
  dataRoot: getOrvletDataRootDir(),
});

function reportHostLog(level: HostLogLevel, args: unknown[]): void {
  if (!parentPort) {
    return;
  }

  try {
    parentPort.postMessage({
      type: HostResponseTypes.Log,
      level,
      source: "host",
      message: args.map((arg) => stringifyHostLogArg(arg)).join(" "),
    });
  } catch {
    // Logging failures should not affect the host main process.
  }
}

const rawConsole = {
  log: console.log.bind(console),
  warn: console.warn.bind(console),
  error: console.error.bind(console),
};

const remoteConnectionProgressContext = createRemoteConnectionProgressContext({
  emit: ({ requestId, level, args, keeper }) => {
    if (!parentPort) {
      return;
    }
    try {
      parentPort.postMessage({
        type: HostResponseTypes.RemoteWorkspaceConnectionLog,
        requestId,
        level,
        message: args.map((arg) => stringifyHostLogArg(arg)).join(" "),
        ...(keeper ? { keeper } : {}),
      });
    } catch {
      // A failure to report connection progress should not interrupt the actual SSH/WSL/Docker connection process.
    }
  },
});

function writeHostLog(level: HostLogLevel, ...args: unknown[]): void {
  const prefix = formatLogPrefix("orvlet-host", process.pid);
  const consoleFn =
    level === "error" ? rawConsole.error : level === "warn" ? rawConsole.warn : rawConsole.log;
  consoleFn(prefix, ...args);
  reportHostLog(level, [prefix, ...args]);
}

const logger = {
  info: (...args: unknown[]) => writeHostLog("info", ...args),
  warn: (...args: unknown[]) => writeHostLog("warn", ...args),
  error: (...args: unknown[]) => writeHostLog("error", ...args),
};

const cronAutomationRepo = new AutomationRepo();
/** Main starts the cron scheduler only once automations exist (specs/scheduled-tasks.md, "When the scheduler process starts"). */
function postAutomationsPresent(): void {
  try {
    parentPort?.postMessage({ type: HostResponseTypes.AutomationsPresent });
  } catch (error) {
    logger.warn("could not tell Main that automations exist", error);
  }
}
// Runs on user-owned runners (specs/runner-scheduled-automations-row1361.md); followed by this Host.
const runnerCronRuns = createRunnerCronRuns({
  repo: cronAutomationRepo,
  runnerHost: { env: process.env },
  logger: { info: (message) => logger.info(message), warn: (message, error) => logger.warn(message, error) },
  onActivity: (runId, active) => postCronRunActivity(runId, active),
});
let serverWorkflowHost: ReturnType<typeof createServerWorkflowHost> | undefined;
/** Pull request watch owned by this Local Host (specs/pull-request-watch.md). */
let pullRequestWatchHost: PullRequestWatchServiceHandle | null = null;

/** Pull request watch and Remote Files; recreated after the task service on every service start. */
const terminalOsc7577Bridge = createDesktopTerminalOsc7577Bridge({
  onAccepted: (record) => {
    logger.info("[host] accepted OSC 7577 terminal resume handoff", {
      terminalId: record.terminalId,
      workspaceKey: record.workspaceKey,
      profile: record.payload.profile,
      tokenPresent: record.payload.tokenPresent,
    });
  },
  onRejected: ({ terminalId, workspaceKey }) => {
    logger.warn("[host] rejected invalid OSC 7577 terminal resume handoff", {
      terminalId,
      workspaceKey,
    });
  },
});

function disposeTaskFollowUpHosts(): void {
  terminalOsc7577Bridge.clear();
  pullRequestWatchHost?.dispose();
  pullRequestWatchHost = null;
  remoteFilesHost?.dispose();
  remoteFilesHost = null;
  disposeCouncilChannelHostBestEffort();
}

/** Single-owner Council runtime channel host (specs/council-r7-seat2-live-desktop-wiring.md). */
let councilChannelHost: LocalHostCouncilChannelHandle | null = null;

function takeCouncilChannelHost(): LocalHostCouncilChannelHandle | null {
  const host = councilChannelHost;
  councilChannelHost = null;
  return host;
}

function disposeCouncilChannelHostBestEffort(): void {
  const host = takeCouncilChannelHost();
  if (host) {
    void host.dispose().catch((error: unknown) => {
      logger.warn("failed to dispose council channel host", error);
    });
  }
}

/** Every Host-owned handle on shutdown, including the account connectors. */
function disposePullRequestWatchHost(): void {
  disposeTaskFollowUpHosts();
  accountConnectorsHost?.dispose();
  accountConnectorsHost = null;
  calDavHost?.dispose();
  calDavHost = null;
  hostRuntimeScaling?.dispose();
  hostRuntimeScaling = null;
}
/** Remote Files owned by this Local Host (specs/remote-files.md). */
let remoteFilesHost: RemoteFilesHostHandle | null = null;
/** The user's own mail, Slack and Google accounts (specs/account-connectors.md). */
let accountConnectorsHost: AccountConnectorsHostHandle | null = null;
/** Optional user-configured CalDAV calendar accounts (specs/caldav-calendar-accounts.md, row 3239). */
let calDavHost: CalDavHostHandle | null = null;
/** Unified Local Host runtime scaling controller adapter (specs/runtime-scaling.md, row 3302). */
let hostRuntimeScaling: HostRuntimeScalingAdapter | null = null;
const cronRunSubscriptions = new Map<string, { dispose(): void }>();

/** A remote schedule whose Host is not connected is missed, not retried (specs/scheduled-tasks.md). */
class RemoteHostNotConnectedError extends Error {
  constructor() {
    super("The remote host is not connected.");
    this.name = "RemoteHostNotConnectedError";
  }
}

/** Main keeps the Mac awake while a scheduled run is in flight (specs/scheduled-tasks.md). */
function postCronRunActivity(runId: string, active: boolean): void {
  try {
    parentPort?.postMessage({ type: HostResponseTypes.CronRunActivity, runId, active });
  } catch (error) {
    logger.warn(`cron run activity was not reported runId=${runId}`, error);
  }
}

interface CronRunDispatchRequest {
  automationId: string;
  runId: string;
  prompt: string;
  /** Title for a new task (event-triggered runs); a linked task keeps its own title. */
  title?: string;
  targetTaskId?: string;
  modelSelection?: ModelSelection;
  mode?: OrvletTaskMode;
  workspacePath: string;
  workspaceIdentity?: string;
  /** Main's local activity signals for scheduled runs (specs/dots.md). */
  userActivity?: import("@orvlet/shared/idle-time-tasks").IdleTaskSignals;
}

function resolveAutomationTargetServices(request: {
  workspacePath: string;
  workspaceIdentity?: string;
}): ServiceCollection {
  const remoteSession = windowRemoteConnectionRegistry.findSessionForWorkspace(request);
  if (remoteSession) {
    if (!remoteSession.workspaceIdentity) {
      throw new Error("Automation The goal Remote Host Lack of workspaceIdentity");
    }
    return windowRemoteConnectionRegistry.resolveScopedServices({
      kind: "remote",
      remoteSessionId: remoteSession.remoteSessionId,
      workspacePath: request.workspacePath,
      workspaceIdentity: remoteSession.workspaceIdentity,
    });
  }
  // remote Automation Not to find the goal logical session When the old party will be silent Local Host,
  // The local model is preferred Registry. Distance identity can only fail, cannot pass Environment fallback.
  if (request.workspaceIdentity && isRemoteWorkspaceIdentity(request.workspaceIdentity)) {
    throw new RemoteHostNotConnectedError();
  }
  if (!activeServices) {
    throw new Error("Local Host services are not initialized.");
  }
  return activeServices;
}

function cronRunSubscriptionKey(taskId: string, traceId: TraceId): string {
  return `${taskId}\u0000${traceId}`;
}

function parseCronRunScheduledAt(runId: string, automationId: string): number | null {
  const prefix = `${automationId}:`;
  if (!runId.startsWith(prefix)) return null;
  const value = Number(runId.slice(prefix.length).split(":")[0]);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

function markCronRunOutcome(params: {
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: "schedule" | "manual";
  outcome: OrvletAutomationRunOutcome;
  error?: string;
}): void {
  void recordCronRunOutcomeBestEffort({
    ...params,
    repo: cronAutomationRepo,
    logWarn: (message, error) => logger.warn(message, error),
  });
}

function disposeCronRunSubscription(key: string): void {
  const disposable = cronRunSubscriptions.get(key);
  if (!disposable) return;
  cronRunSubscriptions.delete(key);
  disposable.dispose();
}

function trackCronRunOutcome(params: {
  orvletTaskService: IOrvletTaskService;
  taskId: string;
  traceId: TraceId;
  expectedInputId?: string;
  remoteSessionId?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  runId: string;
  automationId: string;
  workspaceKey: string;
  scheduledAt: number | null;
  trigger: "schedule" | "manual";
  /** Idle-time runs: stop the turn at this time (end of the allowed hours). */
  stopAt?: number;
  /** A multi-project task: the project this task belongs to, so its result row follows the outcome (ledger row 1908). */
  project?: { workspacePath: string; workspaceIdentity?: string };
}): (result: import("@orvlet/services/session/orvletTaskService").OrvletTaskTerminalOutcome) => void {
  const key = cronRunSubscriptionKey(params.taskId, params.traceId);
  disposeCronRunSubscription(key);
  markCronRunOutcome({ ...params, outcome: "running" });
  let completed = false;
  let disposed = false;
  const onTerminal = (result: import("@orvlet/services/session/orvletTaskService").OrvletTaskTerminalOutcome) => {
      if (disposed || completed || !matchesCronRunCompletion({...params,expectedInputId:params.expectedInputId ?? params.traceId},result)) return;
      completed = true;
      void settleCronRunTerminalOutcome({
        ...params,
        outcome: result.outcome,
        error: result.error,
        repo: cronAutomationRepo,
        logWarn: (message, error) => logger.warn(message, error),
      });
      if (params.project) {
        void cronAutomationRepo
          .setRunProjectResult({ runId: params.runId, project: params.project, outcome: result.outcome, error: result.error ?? null })
          .catch((error: unknown) => logger.warn(`project run outcome was not recorded runId=${params.runId}`, error));
      }
      // Time-to-date tasks are unified after the background is completed and unread, really opened task The navigation link is removed.
      void params.orvletTaskService.setTaskUnread({
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        unread: true,
      });
      disposeCronRunSubscription(key);
    };
  const disposable = params.orvletTaskService.onDynamicTaskTerminalOutcome(params.taskId)(onTerminal);
  const claimHeartbeat =
    params.trigger === "manual"
      ? startManualClaimHeartbeat({
          ...params,
          repo: cronAutomationRepo,
          logWarn: (message, error) => logger.warn(message, error),
        })
      : null;
  postCronRunActivity(params.runId, true);
  // An idle-time run with "stop at the end of the allowed hours" (specs/idle-time-tasks.md): only this
  // run's turn is stopped, through the ordinary stop; its outcome is then recorded as stopped.
  const stopTimer =
    params.stopAt !== undefined
      ? setTimeout(() => {
          logger.info(`idle-time run reached the end of its allowed hours runId=${params.runId}`);
          void params.orvletTaskService
            .stopGeneration({
              taskId: params.taskId,
              workspacePath: params.workspacePath,
              ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
              runId: params.traceId,
            })
            .catch((error: unknown) => logger.warn(`idle-time run stop failed runId=${params.runId}`, error));
        }, Math.max(0, params.stopAt - Date.now()))
      : null;
  cronRunSubscriptions.set(key, {
    dispose() {
      disposed = true;
      if (stopTimer) clearTimeout(stopTimer);
      claimHeartbeat?.dispose();
      disposable.dispose();
      postCronRunActivity(params.runId, false);
    },
  });
  return onTerminal;
}

/** Restore only recorded accepted runs, without admission or prompt replay. */
let cronCompletionRecoveryTail: Promise<void> = Promise.resolve();
function reconcileOutstandingCronContextRuns(): Promise<void> {
  const next = cronCompletionRecoveryTail.then(reconcileOutstandingCronContextRunsOnce);
  cronCompletionRecoveryTail = next.catch(() => undefined);
  return next;
}
async function reconcileOutstandingCronContextRunsOnce(): Promise<void> {
  const owner = activeServices;
  if (!owner || hasDisposedHostResources) return;
  const outstanding = await cronAutomationRepo.listOutstandingContextRuns();
  for (const {run,operation} of outstanding) {
    if (activeServices !== owner || hasDisposedHostResources) return;
    const route = operation.reservation;
    try {
      if (!route.remoteSessionId && isRemoteWorkspaceIdentity(route.workspaceIdentity?.trim() || route.workspacePath)) continue;
      const remote = route.remoteSessionId ? windowRemoteConnectionRegistry.getSession(route.remoteSessionId) : undefined;
      if (route.remoteSessionId && (!remote || remote.workspaceIdentity !== route.workspaceIdentity)) continue;
      const services = route.remoteSessionId
        ? windowRemoteConnectionRegistry.resolveScopedServices({kind:"remote",remoteSessionId:route.remoteSessionId,
            workspacePath:route.workspacePath,workspaceIdentity:route.workspaceIdentity!})
        : resolveAutomationTargetServices(route);
      const service = services.getOptional(IOrvletTaskService);
      if (!service) continue;
      const key = cronRunSubscriptionKey(route.taskId, run.runId as TraceId);
      // Recovery reads are serialized; a restarted owner needs a new explicit history read.
      disposeCronRunSubscription(key);
      const receive = trackCronRunOutcome({orvletTaskService:service,taskId:route.taskId,traceId:run.runId as TraceId,
        expectedInputId:operation.promptCommandId,workspacePath:route.workspacePath,workspaceIdentity:route.workspaceIdentity,
        remoteSessionId:route.remoteSessionId,runId:run.runId,automationId:run.automationId,workspaceKey:run.workspaceKey,
        scheduledAt:run.scheduledAt ?? null,trigger:run.trigger === "schedule" ? "schedule" : "manual"});
      const terminal = await service.queryScheduledPromptCompletion(operation);
      if (terminal && activeServices === owner && !hasDisposedHostResources) receive(terminal);
    } catch(error) {
      // An unavailable original owner stays unresolved. A later explicit lifecycle attach can reconcile it.
      disposeCronRunSubscription(cronRunSubscriptionKey(route.taskId,run.runId as TraceId));
      logger.warn(`Scheduled completion reconciliation unresolved runId=${run.runId}`,error);
    }
  }
}

/** A session the bot's research automation started (its runs' sessions), read from the database. */
async function isDotResearchRunTask(
  loadDot: () => ReturnType<typeof loadDotSettingsFile>,
  taskId: string,
): Promise<boolean> {
  const loaded = await loadDot();
  const automationId = loaded.ok ? loaded.settings?.research.automationId : undefined;
  if (!automationId) return false;
  const automation = await cronAutomationRepo.get(automationId);
  if (automation?.agentProfile !== DOT_RESEARCH_AGENT_PROFILE_ID || automation.targetTaskId) return false;
  const runs = await cronAutomationRepo.listRuns(automationId);
  return runs.some((run) => run.sessionId === taskId);
}

/**
 * Take one time cron/manual run Submitted directly to the present host of V4 task service.
 * within the meeting automation It may be linked to unactivated session, The operating parameters that are saved must first be restored.
 */
async function dispatchCronRun(request: CronRunDispatchRequest): Promise<{
  taskId: string;
  sessionId?: string;
}> {
  // An automation that runs on a user-owned runner never creates a local task
  // (specs/runner-scheduled-automations-row1361.md); its target comes from the stored automation.
  const pendingContext=await cronAutomationRepo.pendingContextOperation(request.automationId);
  if (pendingContext && pendingContext.operation.operationId!==request.runId) throw new ScheduledAdmissionUncertainError(pendingContext.operation.operationId);
  if (pendingContext) {
    const op=pendingContext.operation;
    request={...request,prompt:op.prompt,mode:op.mode,modelSelection:op.modelSelection,workspacePath:op.reservation.workspacePath,workspaceIdentity:op.reservation.workspaceIdentity};
  }
  const storedAutomation = await cronAutomationRepo.get(request.automationId);
  // An idle-time task starts only when this Mac has spare capacity (specs/idle-time-tasks.md). The
  // conditions come from the stored automation, never from the request; a waiting task records no
  // outcome and the scheduler checks it again at retryAt.
  checkIdleTaskRunnable({
    idleConditions: storedAutomation?.idleConditions,
    trigger: parseAutomationRunId(request.runId)?.trigger === "manual" ? "manual" : "schedule",
    userActivity: request.userActivity,
  });
  if (storedAutomation?.executionTarget) {
    if (storedAutomation.executionTarget === "unreadable") {
      throw new CronRunPermanentSetupError(
        "invalid_setup",
        "This automation's runner target could not be read, so it was not run anywhere.",
      );
    }
    return runnerCronRuns.dispatch({
      runId: request.runId,
      automationId: request.automationId,
      prompt: request.prompt,
      workspacePath: storedAutomation.workspacePath,
      target: storedAutomation.executionTarget,
    });
  }
  await checkCronWorkspaceDirectory({
    workspacePath: request.workspacePath,
    ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
  });
  const targetServices = resolveAutomationTargetServices(request);
  const orvletTaskService = targetServices.getOptional(IOrvletTaskService);
  if (!orvletTaskService) {
    throw new Error("Orvlet task service is not initialized.");
  }
  const modelSelectionService = targetServices.getOptional(IModelSelectionService);
  if (!modelSelectionService) {
    throw new Error("The goal Host Model Selection service is not initialized.");
  }
  // Long-term configuration is the original intention; first sent to the target Host It is fixed after analysis run must be reused directly,
  // Not due to change in account or this time Registry Read failure re-interpreting the history of implementation choices.
  const existingRun = await cronAutomationRepo.getRun(request.runId);
  const resolvedSubmissionModelSelection = await resolveAutomationSubmissionModelSelection({
    selection: request.modelSelection,
    fixedSelection: existingRun?.modelSelection,
    modelSelectionService,
    // Repo It has been completed off-line imports before reading; no longer to move around Agent/The Account Service.
    // New values that are not moved or damaged are still clearly rejected by this entry and cannot be considered as followers Workspace.
    readSelection: () =>
      cronAutomationRepo.getModelSelectionForDispatch(
        request.automationId,
        resolveWorkspaceKey(request),
      ),
  });
  const submissionModelSelection = await cronAutomationRepo.fixRunModelSelection(
    request.runId,
    resolvedSubmissionModelSelection,
  );
  let trackedKey: string | null = null;
  const workspaceKey = resolveWorkspaceKey(request);
  // A standalone task that runs in several projects (ledger row 1908): this dispatch starts the first
  // project; the others are started right after, each recorded as its own result of the run.
  const taskProjects = storedAutomation && !request.targetTaskId ? automationProjects(storedAutomation) : [];
  const multiProject = taskProjects.length > 1;
  // Manual and event runs are immediate runs: manual claim heartbeat, no schedule (specs/automation-triggers.md).
  const trigger = parseAutomationRunId(request.runId)?.trigger === "manual" ? "manual" : "schedule";
  const scheduledAt = parseCronRunScheduledAt(request.runId, request.automationId);
  try {
    // Cannot use unbound session createTask of session trace as the first prompt trace:
    // CLI cannot from inputId Returns manual/schedule admission.
    // Create Session trace and implementation runId There are two identities; two sending routes prompt must be used unified runId.
    const promptTraceId = request.runId as TraceId;
    // The profile comes from the stored automation, never from the request (specs/dots.md).
    const stored = pendingContext ? {contextMode:pendingContext.operation.contextMode,contextRevision:pendingContext.operation.revision,agentProfile:undefined,targetTaskId:undefined}
      : await readCronRunStoredBinding(cronAutomationRepo, request.automationId, workspaceKey);
    const agentProfile = stored.agentProfile;
    const loadDot = () => loadDotSettingsFile(resolveDotSettingsFilePath(process.env));
    // A research follow-up continues one of the bot's research tasks, verified here (specs/dots.md).
    const researchFollowUpVerified = await checkDotResearchFollowUpTarget({
      agentProfile,
      storedTargetTaskId: stored.targetTaskId,
      requestTargetTaskId: request.targetTaskId,
      isResearchRunTask: (taskId) => isDotResearchRunTask(loadDot, taskId),
    });
    await checkDotResearchRunnable({
      agentProfile,
      loadDot,
      disableAutomation: () => cronAutomationRepo.setEnabled(request.automationId, false, workspaceKey),
      // Only a scheduled research run waits for the user to be away; Run now and a follow-up the
      // user scheduled for a time never do.
      ...(trigger === "schedule" && request.userActivity && !researchFollowUpVerified ? { userActivity: request.userActivity } : {}),
    });
    // A base branch (specs/scheduled-tasks.md, "Base branch"): the new task starts in a worktree made from it.
    const runWorkspacePath =
      stored.baseBranch && !stored.targetTaskId && !pendingContext
        ? await prepareBaseBranchRunWorkspace({
            baseBranch: stored.baseBranch,
            title: storedAutomation?.title ?? request.automationId,
            workspacePath: request.workspacePath,
            workspaceIdentity: request.workspaceIdentity,
            createWorktree: (worktree) => {
              const git = targetServices.getOptional(IGitService);
              if (!git) throw new Error("Git is not available on this Host.");
              return git.createWorktree(worktree);
            },
          })
        : request.workspacePath;
    let terminalReceiver: ((result: import("@orvlet/services/session/orvletTaskService").OrvletTaskTerminalOutcome) => void) | undefined;
    const delivery = {
      orvletTaskService,
      automationId: request.automationId,
      workspacePath: runWorkspacePath,
      workspaceIdentity: runWorkspacePath === request.workspacePath ? request.workspaceIdentity : undefined,
      targetTaskId: stored.targetTaskId,
      contextMode: stored.contextMode,
      mode: request.mode,
      traceId: promptTraceId,
      modelSelection: submissionModelSelection,
      ...(agentProfile ? { agentProfile } : {}),
      ...(researchFollowUpVerified ? { researchFollowUpVerified } : {}),
      prompt: request.prompt,
      outputSchema: storedAutomation?.outputSchema,
      onTaskReady: ({ taskId, expectedInputId, remoteSessionId }: {taskId:string;existing:boolean;expectedInputId?:string;remoteSessionId?:string}) => {
        trackedKey = cronRunSubscriptionKey(taskId, promptTraceId);
        terminalReceiver = trackCronRunOutcome({
          orvletTaskService,
          taskId,
          traceId: promptTraceId,
          expectedInputId: expectedInputId ?? promptTraceId,
          remoteSessionId: remoteSessionId ?? windowRemoteConnectionRegistry.findSessionForWorkspace(request)?.remoteSessionId,
          workspacePath: runWorkspacePath,
          workspaceIdentity: runWorkspacePath === request.workspacePath ? request.workspaceIdentity : undefined,
          runId: request.runId,
          automationId: request.automationId,
          workspaceKey,
          scheduledAt,
          trigger,
          ...(multiProject ? { project: taskProjects[0] } : {}),
          ...(() => {
            const stopAt = trigger === "schedule" ? idleTaskRunStopAt(storedAutomation?.idleConditions) : undefined;
            return stopAt !== undefined ? { stopAt } : {};
          })(),
        });
        if (multiProject) {
          void cronAutomationRepo
            .setRunProjectResult({ runId: request.runId, project: taskProjects[0]!, sessionId: taskId, outcome: "running" })
            .catch((error: unknown) => logger.warn(`project run start was not recorded runId=${request.runId}`, error));
        }
      },
     };
    const task = stored.contextMode && stored.contextMode !== "new-task-every-run" && !agentProfile
      ? await deliverDurableCronPrompt({repo:cronAutomationRepo,service:orvletTaskService,
          reservation:{automationId:request.automationId,operationId:request.runId,revision:stored.contextRevision!,workspaceKey,
            remoteSessionId:pendingContext?.operation.reservation.remoteSessionId ?? windowRemoteConnectionRegistry.findSessionForWorkspace(request)?.remoteSessionId,
            prompt:request.prompt,modelSelection:submissionModelSelection,mode:request.mode},onTaskReady:delivery.onTaskReady})
      : await deliverCronRunPrompt({...delivery,contextMode:undefined});
    if (stored.contextMode && stored.contextMode !== "new-task-every-run" && terminalReceiver) {
      // An accepted receipt restored before dispatched accounting may already have a durable terminal.
      // Initial task-index baselines stay silent, so reconcile this exact frozen operation explicitly.
      try {
        const accepted = await cronAutomationRepo.getContextOperation(request.runId);
        if (accepted?.phase === "accepted") {
          const terminal = await orvletTaskService.queryScheduledPromptCompletion(accepted.operation);
          if (terminal) terminalReceiver(terminal);
        }
      } catch(error) {
        logger.warn(`Accepted scheduled completion remains unresolved runId=${request.runId}`,error);
      }
    }
    if (multiProject) {
      await fanOutProjectRuns({
        runId: request.runId,
        automationId: request.automationId,
        prompt: request.prompt,
        outputSchema: delivery.outputSchema,
        mode: request.mode,
        modelSelection: submissionModelSelection,
        projects: taskProjects.slice(1),
        store: cronAutomationRepo,
        resolveTaskService: (project) => {
          const service = resolveAutomationTargetServices(project).getOptional(IOrvletTaskService);
          if (!service) throw new Error("Orvlet task service is not initialized.");
          return service;
        },
        keepSubscription: (key, dispose) => {
          cronRunSubscriptions.set(key, { dispose });
        },
        releaseSubscription: disposeCronRunSubscription,
        logWarn: (message, error) => logger.warn(message, error),
      });
    }
    if (!request.targetTaskId && request.title) {
      // An event-triggered run names its task after the automation and the event, so the trigger
      // context appended to the prompt never becomes the title (specs/automation-triggers.md). The
      // automation session is persisted by its first prompt, so the title follows the send.
      await orvletTaskService
        .renameTask({
          taskId: task.taskId,
          workspacePath: request.workspacePath,
          ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
          title: request.title,
        })
        .catch((error: unknown) => {
          logger.warn(`automation task title was not set runId=${request.runId}`, error);
        });
    }
    return { taskId: task.taskId, sessionId: task.taskId };
  } catch (error) {
    if (trackedKey) disposeCronRunSubscription(trackedKey);
    // A deferred research run did not start: no outcome is recorded; the scheduler tries again.
    if (error instanceof CronRunDeferredError || error instanceof ScheduledAdmissionUncertainError) throw error;
    markCronRunOutcome({
      runId: request.runId,
      automationId: request.automationId,
      workspaceKey,
      scheduledAt,
      trigger,
      outcome: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
}

async function dispatchManualAutomationRun(params: {
  automation: OrvletAutomation;
  run: OrvletAutomationRun;
}): Promise<void> {
  logger.info(
    `direct manual automation dispatch started automation=${params.automation.automationId} runId=${params.run.runId}`,
  );
  let result: Awaited<ReturnType<typeof dispatchCronRun>>;
  try {
    result = await dispatchCronRun({
      automationId: params.automation.automationId,
      runId: params.run.runId,
      // The task's SKILL.md when it exists (ledger row 1781), else the stored prompt.
      prompt: await resolveAutomationRunPrompt(params.automation),
      targetTaskId: params.automation.targetTaskId,
      modelSelection: params.run.modelSelection ?? params.automation.modelSelection,
      mode: params.automation.mode,
      workspacePath: params.automation.workspacePath,
      workspaceIdentity: params.automation.workspaceIdentity,
    });
  } catch (error) {
    logger.warn(
      `direct manual automation dispatch failed automation=${params.automation.automationId} runId=${params.run.runId}:`,
      error,
    );
    if (error instanceof ScheduledAdmissionUncertainError) throw error;
    await settleManualDispatchFailureBestEffort({
      repo: cronAutomationRepo,
      automationId: params.automation.automationId,
      runId: params.run.runId,
      workspaceKey: params.automation.workspaceKey,
      scheduledAt: params.run.scheduledAt ?? null,
      trigger: "manual",
      dispatchError: error,
      logWarn: (message, releaseError) => logger.warn(message, releaseError),
    });
    throw error;
  }

  try {
    await cronAutomationRepo.markManualRunDispatched({
      runId: params.run.runId,
      sessionId: result.sessionId ?? null,
      dispatchedAt: Date.now(),
    });
  } catch (error) {
    // prompt already accepted/queued, Repeat and accumulated number of failures cannot be concealed as a failure of the file and release the lock in advance;
    // The real end remains trackCronRunOutcome To avoid the same automation Repeat the line.
    logger.warn(
      `Write back manual automation dispatched Status and Operations Failure automation=${params.automation.automationId} runId=${params.run.runId}`,
      error,
    );
  }
  // sendPrompt ACK It may only indicate entrance busy queue; manual claim must be kept in conformity turn The final.
  logger.info(
    `direct manual automation dispatch accepted automation=${params.automation.automationId} runId=${params.run.runId} taskId=${result.taskId}`,
  );
}

// Node warning Not a remote connection fails, transformed into structuralization warn, Avoid the default stderr was misleading error.
process.on("warning", (warning) => logger.warn(`${warning.name}: ${warning.message}`));

// Local-only Host memory diagnostics: a gated `[memory]` line in the Host log every 60 seconds.
// The counters come from the providers each service factory registers.
const hostMemoryDiagnosticsLog = startHostMemoryDiagnosticsLog({
  logger,
  collectCounters: collectServiceMemoryDiagnostics,
});

const runtimeProcessLifecycleReporter = {
  onSpawn(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessSpawned,
      ...event,
    });
  },
  onReady(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessReady,
      ...event,
    });
  },
  onExit(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessExited,
      ...event,
      signal: event.signal ?? null,
    });
  },
  onError(event) {
    if (!parentPort) {
      return;
    }

    parentPort.postMessage({
      type: HostResponseTypes.AgentProcessError,
      ...event,
    });
  },
  onException(event) {
    parentPort?.postMessage({ type: HostResponseTypes.AgentProcessException, ...event });
  },
} satisfies NonNullable<Parameters<typeof createLocalServices>[0]>["processLifecycleReporter"];

// The local services report this Host's tasks with a running turn (specs/dots.md, "Only while you
// are away"); Main uses it to hold scheduled research and to warn before an owner closes.
let localTurnCount = 0;
let localTurnTitles: readonly string[] = [];
const runtimeTaskReporter = {
  onRunningTaskCountChanged(event) {
    localTurnCount = event.runningTaskCount;
    localTurnTitles = event.runningTaskTitles ?? [];
    reportHostRunningTaskCount();
  },
} satisfies NonNullable<Parameters<typeof createLocalServices>[0]>["taskRuntimeReporter"];

// Prompt RPCs whose task meta is not available (a brand-new local task): the count keeps the
// quit guard correct and the first user message names the running work in the dialog.
const untrackedPromptTitles = new Map<string, string>();
let untrackedPromptKeySeed = 0;
function reportHostRunningTaskCount(): void {
  parentPort?.postMessage({
    type: HostResponseTypes.AgentRunningTaskCountChanged,
    runningTaskCount:
      workspaceTaskTracker.getTotalRunningTaskCount() + untrackedPromptTitles.size + localTurnCount,
    // Names for the close/quit prompt (specs/desktop-windows.md §5).
    runningTaskTitles: [
      ...workspaceTaskTracker.getRunningTaskTitles(),
      ...untrackedPromptTitles.values(),
      ...localTurnTitles,
    ].slice(0, 20),
    localTurnCount,
  });
}

const workspaceTaskTracker = createHostWorkspaceTaskTracker((event) => {
  parentPort?.postMessage({
    type: HostResponseTypes.WorkspaceRunningTaskCountChanged,
    ...event,
  });
  windowRemoteConnectionRegistry.setWorkspaceRunningTaskCount(event);
  reportHostRunningTaskCount();
});

function isOrvletTaskMeta(value: unknown): value is OrvletTaskMeta {
  return (
    typeof value === "object" &&
    value !== null &&
    "taskId" in value &&
    "workspacePath" in value &&
    "traceId" in value &&
    typeof (value as { taskId?: unknown }).taskId === "string" &&
    typeof (value as { workspacePath?: unknown }).workspacePath === "string" &&
    typeof (value as { traceId?: unknown }).traceId === "string"
  );
}

function isRemoteMirrorableStreamEvent(
  event: OrvletStreamEvent,
): event is TaskStreamMirrorableEvent {
  return event.type !== "task_stream_mirror_batch" && event.type !== "task_snapshot_updated";
}

function sessionMailboxService(route?: SessionMessageRemoteRoute) {
  if (!route) return activeServices?.getOptional(IOrvletTaskService);
  const current = windowRemoteConnectionRegistry.listSessions().find(session => session.remoteSessionId === route.remoteSessionId);
  if (!current || current.generation !== route.generation || current.sourceAvailability !== "online" ||
      current.workspaceIdentity !== route.workspaceIdentity || current.workspacePath !== route.workspacePath) return undefined;
  return windowRemoteConnectionRegistry.resolveScopedServices({
    kind: "remote", remoteSessionId: route.remoteSessionId, workspaceIdentity: route.workspaceIdentity, workspacePath: route.workspacePath,
  }).getOptional(IOrvletTaskService);
}

function createReportingRemoteOrvletTaskService<T extends object>(
  service: T,
  options?: {
    remoteMailboxRoute?: (meta: OrvletTaskMeta) => SessionMessageRemoteRoute | undefined;
    reportRunningPromptCount?: boolean;
    taskRealtimePort?: ReturnType<typeof createTaskRealtimeBridgeForHostInit>;
    materializePromptAttachments?: (params: {
      taskId: string;
      traceId: TraceId;
      content: string;
      attachments?: OrvletPromptAttachment[];
    }) => Promise<{ content: string; attachments?: OrvletPromptAttachment[] }>;
  },
): T {
  const workspaceProxyState = createHostRemoteWorkspaceProxyState();

  function forwardSessionMessageRequest(request: unknown): void {
    parentPort?.postMessage({
      type: HostResponseTypes.SessionMessageSendRequested,
      request,
    });
  }

  function subscribeSessionMessageRequests(target: T, meta: OrvletTaskMeta): void {
    const onDynamicWorkspaceEvent = Reflect.get(target, "onDynamicWorkspaceEvent");
    if (typeof onDynamicWorkspaceEvent !== "function") {
      return;
    }
    const subscribe = onDynamicWorkspaceEvent.call(target, {
      workspacePath: meta.workspacePath,
      ...(meta.workspaceIdentity ? { workspaceIdentity: meta.workspaceIdentity } : {}),
    });
    if (typeof subscribe !== "function") {
      return;
    }
    workspaceProxyState.ensureWorkspaceSubscription(meta, () =>
      subscribe((event: unknown) => {
        if (
          typeof event === "object" &&
          event !== null &&
          (event as { type?: unknown }).type === "workspace_session_message_send_requested"
        ) {
          forwardSessionMessageRequest((event as { request?: unknown }).request);
        }
      }),
    );
  }

  function rememberTaskMeta(result: unknown): void {
    if (isOrvletTaskMeta(result)) {
      workspaceProxyState.rememberTaskMeta(result);
      const remoteRoute = options?.remoteMailboxRoute?.(result);
      if (options?.remoteMailboxRoute && !remoteRoute) return;
      subscribeSessionMessageRequests(service, result);
      parentPort?.postMessage({
        type: HostResponseTypes.SessionRouteAnnounce,
        route: {
          workspaceKey: result.workspaceIdentity?.trim() || result.workspacePath,
          ...(remoteRoute ? { remoteRoute } : {}),
          sessionId: result.taskId,
        },
      });
    }
  }

  function rememberTaskMetasFromResult(result: unknown): void {
    if (Array.isArray(result)) {
      for (const item of result) {
        rememberTaskMetasFromResult(item);
      }
      return;
    }
    rememberTaskMeta(result);
    if (typeof result !== "object" || result === null) {
      return;
    }
    const items = (result as { items?: unknown }).items;
    if (Array.isArray(items)) {
      for (const item of items) {
        rememberTaskMeta(item);
      }
    }
    const snapshot = (result as { snapshot?: unknown }).snapshot;
    if (typeof snapshot === "object" && snapshot !== null) {
      rememberTaskMeta((snapshot as { meta?: unknown }).meta);
    }
    rememberTaskMeta((result as { meta?: unknown }).meta);
  }

  async function prepareRemotePromptParams(params: {
    taskId: string;
    traceId: TraceId;
    content: string;
    attachments?: OrvletPromptAttachment[];
  }): Promise<{
    taskId: string;
    traceId: TraceId;
    content: string;
    attachments?: OrvletPromptAttachment[];
  }> {
    if (!options?.materializePromptAttachments) {
      return params;
    }
    return {
      ...params,
      ...(await options.materializePromptAttachments(params)),
    };
  }

  async function mirrorRemotePrompt(
    target: T,
    sendPrompt: (...args: unknown[]) => Promise<unknown>,
    params: {
      taskId: string;
      traceId: TraceId;
      content: string;
      attachments?: OrvletPromptAttachment[];
    },
  ): Promise<unknown> {
    const taskRealtimePort = options?.taskRealtimePort;
    const meta = workspaceProxyState.getTaskMeta(params.taskId);
    if (!taskRealtimePort || !meta) {
      return sendPrompt.call(target, params);
    }

    const mirrorTarget = {
      workspacePath: meta.workspacePath,
      workspaceIdentity: meta.workspaceIdentity,
      workspaceKey: resolveWorkspaceKey(meta),
      taskId: params.taskId,
      runId: params.traceId,
      traceId: params.traceId,
    };
    const leaseResult = await taskRealtimePort
      .acquireTaskRunLease(mirrorTarget)
      .catch((error: unknown) => {
        logger.warn("Remote runtime realtime lease failed:", error);
        return null;
      });
    if (!leaseResult?.acquired) {
      return sendPrompt.call(target, params);
    }

    taskRealtimePort.publishStreamOp(mirrorTarget, {
      kind: "user_message",
      messageId: `user-${params.traceId}`,
      content: params.content,
      attachments: params.attachments,
      timestamp: Date.now(),
    });

    // Writing the path (send/stop/interaction has been shrinking v4 command face; this mirror is like **read the path** —
    // taskRealtimePort → The Phone relay → The phone end
    // orvletSessionStore The entire consumer chain is OrvletStreamEvent. The conclusions of the evaluation of two programs:
    // a) relay Directly transmitted v4 The phone consumption v4 store (Re: Required to be repeated relay stream-op
    //    protocol + The phone end store;
    // b) ↓→OrvletStreamEvent The same price is re-telling adapter mapSessionEvent,
    //    The rejection.
    // This mirror is kept legacy The source’s not moving.
    const dynamicStreamEvent = Reflect.get(target, "onDynamicStreamEvent");
    const streamDisposable =
      typeof dynamicStreamEvent === "function"
        ? dynamicStreamEvent.call(
            target,
            params.taskId,
          )((event: OrvletStreamEvent) => {
            if (isRemoteMirrorableStreamEvent(event)) {
              taskRealtimePort.publishStreamOp(mirrorTarget, {
                kind: "stream_event",
                event,
              });
            }
          })
        : null;

    try {
      return await sendPrompt.call(target, params);
    } finally {
      // The Distance orvlet-server no desktop realtime port; by window Host within
      // remote facade take over lease and stream mirror, to ensure UI Could continue to receive a remote session stream.
      streamDisposable?.dispose();
      taskRealtimePort.releaseTaskRunLease(mirrorTarget);
    }
  }

  function finishWorkspaceTask(taskId: string, meta: OrvletTaskMeta): void {
    workspaceProxyState.disposeTaskReadySubscription(taskId);
    workspaceTaskTracker.finish(taskId, meta);
  }

  function beginWorkspaceTask(target: T, taskId: string, meta: OrvletTaskMeta): boolean {
    const started = workspaceTaskTracker.begin(taskId, meta);
    if (!started) {
      return false;
    }
    const onDynamicTaskReady = Reflect.get(target, "onDynamicTaskReady");
    if (typeof onDynamicTaskReady !== "function") {
      workspaceTaskTracker.finish(taskId, meta);
      throw new Error("remote Orvlet task service does not expose onDynamicTaskReady");
    }
    const subscribe = onDynamicTaskReady.call(target, taskId);
    if (typeof subscribe !== "function") {
      workspaceTaskTracker.finish(taskId, meta);
      throw new Error("remote Orvlet task ready event is not subscribable");
    }
    workspaceProxyState.trackTaskReady(
      taskId,
      meta,
      (listener) => subscribe(listener),
      () => finishWorkspaceTask(taskId, meta),
    );
    return true;
  }

  // remote workspace of Orvlet Agent manager Run in the distance server, desktop main cannot be seen directly
  // `handles` The state. sendPrompt Promise Only the distance ACK, must wait task ready to allow recycling workspace.
  return new Proxy(service, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if ((property === "createTask" || property === "resumeTask") && typeof value === "function") {
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          rememberTaskMeta(result);
          return result;
        };
      }
      if (
        (property === "listTasks" ||
          property === "listPinnedTasks" ||
          property === "listTaskList" ||
          property === "listArchivedTasks" ||
          property === "getTaskMeta" ||
          property === "getTaskSnapshot" ||
          property === "getTaskSnapshotWithEtag") &&
        typeof value === "function"
      ) {
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          rememberTaskMetasFromResult(result);
          return result;
        };
      }
      if (property === "releaseWorkspacePreparation" && typeof value === "function") {
        return async (...args: unknown[]) => {
          const result = await value.apply(target, args);
          const context = args[0];
          if (
            typeof context === "object" &&
            context !== null &&
            typeof (context as { workspacePath?: unknown }).workspacePath === "string"
          ) {
            const workspaceContext = context as {
              workspacePath: string;
              workspaceIdentity?: string;
            };
            // pooled Host not to tab to leave; runtime After successful release, it must be synchronized to dissolve Host The agency quotes,
            // otherwise task meta and dynamic events listener It will grow unilaterally throughout the application life cycle.
            workspaceProxyState.clearWorkspace(workspaceContext);
            workspaceTaskTracker.clearWorkspace(workspaceContext);
          }
          return result;
        };
      }
      const shouldWrapSendPrompt =
        options?.reportRunningPromptCount !== false ||
        Boolean(options?.taskRealtimePort) ||
        Boolean(options?.materializePromptAttachments);
      if (property !== "sendPrompt" || typeof value !== "function" || !shouldWrapSendPrompt) {
        return value;
      }

      return async (...args: unknown[]) => {
        let trackedTask: { taskId: string; meta: OrvletTaskMeta; started: boolean } | undefined;
        let untrackedPromptKey: string | null = null;
        const beginUntrackedPrompt = (title: string) => {
          untrackedPromptKey = `prompt:${(untrackedPromptKeySeed += 1)}`;
          untrackedPromptTitles.set(untrackedPromptKey, title.trim().slice(0, 200) || "Agent turn");
          reportHostRunningTaskCount();
        };
        try {
          const params = args[0];
          if (
            typeof params === "object" &&
            params !== null &&
            typeof (params as { taskId?: unknown }).taskId === "string" &&
            typeof (params as { traceId?: unknown }).traceId === "string" &&
            typeof (params as { content?: unknown }).content === "string"
          ) {
            const promptParams = params as {
              taskId: string;
              traceId: TraceId;
              content: string;
              attachments?: OrvletPromptAttachment[];
            };
            const taskMeta = workspaceProxyState.getTaskMeta(promptParams.taskId) as
              | OrvletTaskMeta
              | undefined;
            if (taskMeta) {
              trackedTask = {
                taskId: promptParams.taskId,
                meta: taskMeta,
                started: beginWorkspaceTask(target, promptParams.taskId, taskMeta),
              };
            } else if (options?.reportRunningPromptCount !== false) {
              // task meta It is not safe to falsify when there is no workspace identity; retain only ACK During the period Host withdrawal from the diagnosis,
              // not to be fallback Participation workspace runtime The release of the judgment.
              beginUntrackedPrompt(promptParams.content);
            }
            const preparedParams = await prepareRemotePromptParams(promptParams);
            return await mirrorRemotePrompt(
              target,
              value.bind(target) as (...promptArgs: unknown[]) => Promise<unknown>,
              preparedParams,
            );
          }
          if (options?.reportRunningPromptCount !== false) {
            beginUntrackedPrompt("Agent turn");
          }
          return await value.apply(target, args);
        } catch (error) {
          if (trackedTask?.started) {
            finishWorkspaceTask(trackedTask.taskId, trackedTask.meta);
          }
          throw error;
        } finally {
          if (untrackedPromptKey) {
            untrackedPromptTitles.delete(untrackedPromptKey);
            untrackedPromptKey = null;
            reportHostRunningTaskCount();
          }
        }
      };
    },
  });
}

function warmUpOrvletAgent(
  services: ServiceCollection,
  context: { workspacePath?: string; workspaceIdentity?: string },
  reason: string,
): void {
  if (!context.workspacePath) {
    return;
  }
  const workspacePath = context.workspacePath;
  const workspaceIdentity = context.workspaceIdentity;
  const orvletSessionService = services.getOptional(IOrvletSessionService);
  if (!orvletSessionService) {
    return;
  }
  void orvletSessionService
    .initializeWorkspace({
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    })
    .then((result) => {
      if (!result.available) {
        if (result.reasonCode === "provider_not_ready") {
          logger.info(
            `Orvlet agent warmup waiting for provider/model (${reason}) workspace=${workspacePath}`,
          );
          return;
        }
        logger.warn(
          `Orvlet agent warmup unavailable (${reason}) workspace=${workspacePath} reason=${result.reason ?? "unknown"}`,
        );
        return;
      }
      // Model candidates and preferences have been targeted Host ModelSelectionView to be provided; workspace
      // presentation Only left mode and slash commands. Preheat cannot be read presentation Additional creation
      // Agent App, Otherwise it MCP close It will occupy the protocol channel and block the real Session to initiate.
      logger.info(
        `Orvlet agent warmup ready (${reason}) workspace=${workspacePath} transport=${result.transportKind ?? "unknown"}`,
      );
    })
    .catch((error) => {
      logger.warn(`Orvlet agent warmup failed (${reason}) workspace=${workspacePath}:`, error);
    });
}

// The back-to-back output query needs to be independent debug logger, The factory imports cannot be lost with the removal of other log callers.
const rpcDebugLogger = createServiceLogger("rpc");

function logRpc(message: string, ...args: unknown[]): void {
  const level = resolveRpcLogLevel(message, ...args);
  if (level === "debug") {
    rpcDebugLogger.debug(undefined, message, ...args);
    return;
  }
  logger[level](message, ...args);
}

function formatRemoteTargetForLog(target: RemoteTarget): string {
  switch (target.kind) {
    case "ssh":
      return `ssh:${target.username}@${target.host}:${target.port ?? 22}`;
    case "wsl": {
      const user = target.user?.trim();
      const distro = target.distro ?? "default";
      return user ? `wsl:${distro}:${user}` : `wsl:${distro}`;
    }
    case "docker":
      return `docker:${target.container}`;
    case "devcontainer":
      return target.sshTarget
        ? `devcontainer:${target.sshTarget.username}@${target.sshTarget.host}:${target.sshTarget.port ?? 22}`
        : "devcontainer:local";
  }
}

console.log = (...args: unknown[]) => {
  rawConsole.log(...args);
  reportHostLog("info", args);
  remoteConnectionProgressContext.report("info", args);
};

console.warn = (...args: unknown[]) => {
  rawConsole.warn(...args);
  reportHostLog("warn", args);
  remoteConnectionProgressContext.report("warn", args);
};

console.error = (...args: unknown[]) => {
  rawConsole.error(...args);
  // Electron sets Node warning Go first console.error, while process warning listener Then will again
  // Structured records warn; If you continue to report, it will be the same warning Leave one error and one warn.
  if (!shouldReportHostConsoleError(args)) {
    return;
  }
  reportHostLog("error", args);
  remoteConnectionProgressContext.report("error", args);
};

/** current host Registered service collections, process withdrawal used for unified recycling of local resources */
let databaseStartup: ReturnType<typeof createHostDatabaseStartup> | undefined;
const pendingStartupAttachments = new Map<string, () => void>();
let activeServices: ServiceCollection | null = null;
let cronCompletionLifecycleDisposable: {dispose():void} | null = null;
// Computer Use host↔main bridge (specs/computer-use.md): Main owns the native helper.
const computerUseMainBridge = createComputerUseMainBridge({
  postToMain: (message) => {
    if (!parentPort) throw new Error("parentPort unavailable");
    parentPort.postMessage(message);
  },
  stopSession: async ({ sessionId, workspacePath, workspaceIdentity }) => {
    const taskService = activeServices?.getOptional(IOrvletTaskService);
    await taskService?.stopGeneration({
      taskId: sessionId,
      workspacePath,
      ...(workspaceIdentity ? { workspaceIdentity } : {}),
    });
  },
  logger: { warn: (message, details) => logger.warn(message, details) },
});
// The resource manager is only main Once upon request, Host It does not maintain any cycle timer.
const hostResourceUsageResponder = createHostResourceUsageResponder({
  getAgentService: () => activeServices?.getOptional(IOrvletAgentService),
  postMessage: (message) => parentPort?.postMessage(message),
});
let activeSessionRealtimePort: ReturnType<typeof createTaskRealtimeBridgeForHostInit> = null;
let hasDisposedHostResources = false;
const mcpMilestones = new MilestoneHub();
const publishMcpMilestone = mcpMilestones.publish.bind(mcpMilestones);
const mcpMilestoneLifetime = new AbortController();
let disposeHostResourcesInFlight: Promise<HostShutdownResult> | null = null;

async function resolveDesktopRemoteRuntimeNetwork(
  target: RemoteTarget,
): Promise<RemoteRuntimeNetworkOptions | undefined> {
  if (target.kind !== "wsl") {
    return undefined;
  }
  const settingService = activeServices?.getOptional(ISettingService);
  if (!settingService) {
    return undefined;
  }
  try {
    const settings = await settingService.get();
    return {
      authoritative: true,
      httpProxy: settings.httpProxy,
      noProxy: settings.httpProxyNoProxy,
    };
  } catch {
    // Keep the original remote connection behavior when reading fails, not allowing the network to enhance WSL Workspace directly blocked.
    return undefined;
  }
}

async function disposeHostRemoteConnection(connection: HostRemoteConnection): Promise<void> {
  await connection.disposeAndWait({ timeoutMs: 5_000 });
}

async function createWindowRemoteConnectionHandle(params: {
  target: RemoteTarget;
  remoteAssets: RemoteAssetDirs;
  signal: AbortSignal;
}): Promise<WindowRemoteConnectionHandle<ServiceCollection, HostRemoteConnectionCapabilities>> {
  if (!activeServices) throw new Error("Local Host services are not initialized.");
  const clientConfigService = activeServices.get(IClientConfigService);
  if (params.signal.aborted) {
    throw new Error("Remote connection is canceled");
  }
  const closeListeners = new Set<(event: WindowRemoteConnectionCloseEvent) => void>();
  const notifyClose = (event: WindowRemoteConnectionCloseEvent) => {
    for (const listener of closeListeners) {
      listener(event);
    }
  };
  const connection = await setupRemoteConnection(
    params.target,
    params.remoteAssets,
    await resolveDesktopRemoteRuntimeNetwork(params.target),
    (exitCode) => notifyClose({ exitCode, signal: null }),
    params.target.kind === "ssh" ? "caller-serialized" : "remote",
    params.target.kind === "ssh" || params.target.kind === "devcontainer"
      ? params.signal
      : undefined,
    // The renderer learns whether this connection rejoined a server that kept running
    // (specs/ssh-remote-workspaces.md): the structured state rides on a connection-log message.
    (info) =>
      remoteConnectionProgressContext.report(
        "info",
        [info.resumed ? "Rejoined the remote server that kept running." : "Started a remote server that keeps running when this connection ends."],
        { resumed: info.resumed, ...(info.detachedMs !== undefined ? { detachedMs: info.detachedMs } : {}) },
      ),
  );

  if (params.signal.aborted) {
    await disposeHostRemoteConnection(connection);
    throw new Error("Remote connection is canceled");
  }

  const backendConnection = connection;
  const materializePromptAttachments = async (request: {
    taskId: string;
    traceId: TraceId | string;
    content: string;
    attachments?: OrvletPromptAttachment[];
  }) => {
    const result = await materializeRemotePromptAttachments(request, {
      backend: backendConnection.backend,
    });
    return { content: result.content, attachments: result.attachments };
  };
  const promptAttachmentTransferService = createRemotePromptAttachmentTransferService(
    backendConnection.backend,
    {
      onJanitorError: (error: unknown) =>
        logger.warn("remote prompt attachment janitor failed", error),
    },
  );
  const services = createRemoteWorkspaceServiceCollection({
    credentialEncryption: credentialMainBridge,
    clientConfigService,
    connectionServices: backendConnection.services,
    admitRemoteTaskMove: (request): { assertCurrent(): void } => windowRemoteConnectionRegistry.admitTaskWorkspaceMove(request, services),
    sourceServices: activeServices ?? undefined,
    parentPort,
    createRemotePromptAttachmentSessionService: (service) =>
      createRemotePromptAttachmentSessionService(service, {
        materializePromptAttachments,
      }),
    createRemotePromptAttachmentTaskService: (service) =>
      createRemotePromptAttachmentTaskService(service, {
        materializePromptAttachments,
      }),
    createReportingRemoteOrvletTaskService: (service) =>
      createReportingRemoteOrvletTaskService(service, {
        taskRealtimePort: activeSessionRealtimePort ?? undefined,
        remoteMailboxRoute: meta => {
          const match = windowRemoteConnectionRegistry.listSessions().find(session => {
            if (session.workspacePath !== meta.workspacePath || !session.workspaceIdentity ||
                session.workspaceIdentity !== meta.workspaceIdentity || session.sourceAvailability !== "online") return false;
            return windowRemoteConnectionRegistry.resolveScopedServices({
              kind: "remote", remoteSessionId: session.remoteSessionId, workspacePath: meta.workspacePath, workspaceIdentity: session.workspaceIdentity,
            }) === services;
          });
          if (!match?.workspaceIdentity) return undefined;
          return { remoteSessionId: match.remoteSessionId, workspacePath: meta.workspacePath, workspaceIdentity: match.workspaceIdentity, generation: match.generation };
        },
      }),
    promptAttachmentTransferService,
    runtimePreferencesBridge: {
      onError: (error: unknown) => logger.warn("remote runtime preferences bridge failed", error),
    },
  });
  // Move to runner (specs/cloud-runner-sessions.md): runners are SSH hosts; this Host reads the
  // project of one of its own local tasks and copies it over this connection. Task window leases and
  // web remote clients never reach it (exposeServicesOnMessagePort).
  registerRunnerHandoffHostService(services, params.target, backendConnection.backend, {
    isLocalTask: createLocalTaskCheck(() => activeServices?.getOptional(IOrvletTaskService)),
    log: (message) => logger.info(`[runner-handoff] ${message}`),
    // The Git-state move and move back (specs/task-host-move.md, "Desktop").
    ...(params.target.kind === "ssh"
      ? { moves: { target: params.target, dataRoot: getOrvletDataRootDir } }
      : {}),
  });

  let disposed = false;
  const remoteMediaPreviewFactory = !remoteMediaRangePreviewEnabled
    ? undefined
    : (scope: Extract<WindowHostAttachmentScope, { kind: "remote" }>) =>
        createRemoteMediaPreviewProxy({
          fileService: services.get(IFileService),
          logger: {
            debug: (message, metadata) => {
              if (process.env.NODE_ENV !== "production") logger.info(message, metadata);
            },
            warn: (message, metadata) => logger.warn(message, metadata),
          },
          scope,
          requestLimiter: hostRemoteMediaRequestLimiter,
        });
  return {
    services,
    capabilities:
      "backend" in connection
        ? {
            browserRecordingUploader: connection.backend,
            ...(remoteMediaPreviewFactory ? { remoteMediaPreviewFactory } : {}),
          }
        : {},
    onDidClose(listener) {
      closeListeners.add(listener);
      return { dispose: () => closeListeners.delete(listener) };
    },
    async dispose() {
      if (disposed) {
        return;
      }
      disposed = true;
      closeListeners.clear();
      await disposeServiceResourcesAndWait(services);
      await disposeHostRemoteConnection(connection);
    },
  };
}

const windowRemoteConnectionRegistry = createWindowRemoteConnectionRegistry<
  ServiceCollection,
  HostRemoteConnectionCapabilities
>({
  connect: (request) => createWindowRemoteConnectionHandle(request),
  createId: randomUUID,
  releaseWorkspace: async (services, context) => {
    await services.get(IOrvletTaskService).releaseWorkspacePreparation({
      workspacePath: context.workspacePath,
      ...(context.workspaceIdentity ? { workspaceIdentity: context.workspaceIdentity } : {}),
      provider: ORVLET_AGENT_PROVIDER,
    });
    logger.info(
      `released WSL workspace runtime, workspaceKey=${context.workspaceIdentity?.trim() || context.workspacePath}`,
    );
  },
  onWorkspaceReleaseError: (context, error) => {
    logger.warn(
      `failed to release WSL workspace runtime, workspaceKey=${context.workspaceIdentity?.trim() || context.workspacePath}`,
      error,
    );
  },
  onSessionClosed: (event) => {
    // logical session When off line attachment It remains old services/Subscription; Following sessionId
    // Changes only release transport, Not old ID Find these ports. Host Unified source unified closing all clientMode.
    windowHostAttachmentRegistry.detachRemoteSessionAttachments(event.remoteSessionId);
    const session = windowRemoteConnectionRegistry.getSession(event.remoteSessionId);
    if (session?.workspacePath && session.workspaceIdentity) {
      windowHostControllerRuntime.disconnectSource({
        kind: "remote",
        remoteSessionId: event.remoteSessionId,
        workspacePath: session.workspacePath,
        workspaceIdentity: session.workspaceIdentity,
      });
    }
    parentPort?.postMessage({
      type: HostResponseTypes.RemoteWorkspaceClosed,
      remoteSessionId: event.remoteSessionId,
      reason: "connection-closed",
      exitCode: event.exitCode,
      signal: event.signal,
      ...(event.error ? { error: event.error } : {}),
    });
    logWindowHostTopology("remote-connection-closed");
  },
});

const windowHostControllerRuntime = createWindowHostControllerRuntime({
  createId: randomUUID,
  onSourceReleased: (scope) => serverWorkflowHost?.sourceReleased(scope),
  onSourceReady: (scope, tasks) => {
    serverWorkflowHost?.sourceReady(scope, tasks);
    if (scope.kind === "local" && !scope.workspaceIdentity?.trim()) {
      try {
        parentPort?.postMessage({ type: HostResponseTypes.TaskWindowWorkspaceReady, workspacePath: scope.workspacePath });
      } catch {
        // Main may have exited while this read-only source finished loading.
      }
    }
  },
  onSourceError: (scope, operation, error) => {
    logger.warn(
      `window Controller source ${operation} failed, scope=${scope.kind}, workspaceKey=${scope.workspaceIdentity?.trim() || scope.workspacePath}`,
      error,
    );
  },
  resolveSource: (scope) => {
    const remoteSession = windowRemoteConnectionRegistry.findSessionForWorkspace(scope);
    if (remoteSession?.workspacePath && remoteSession.workspaceIdentity) {
      const controllerScope = {
        kind: "remote" as const,
        remoteSessionId: remoteSession.remoteSessionId,
        workspacePath: remoteSession.workspacePath,
        workspaceIdentity: remoteSession.workspaceIdentity,
      };
      if (remoteSession.sourceAvailability !== "online") {
        return { scope: controllerScope, sourceAvailability: "offline" as const };
      }
      const services = windowRemoteConnectionRegistry.resolveScopedServices(controllerScope);
      return {
        scope: controllerScope,
        taskService: services.get(IOrvletTaskService),
        agentService: services.getOptional(IOrvletAgentService),
        sourceAvailability: "online" as const,
      };
    }
    // remote history scope When unconnected or removed, you can never fall back to the local area tasks-index.
    if (scope.workspaceIdentity && isRemoteWorkspaceIdentity(scope.workspaceIdentity)) {
      return null;
    }
    const taskService = activeServices?.getOptional(IOrvletTaskService);
    if (!taskService) {
      return null;
    }
    return {
      scope: {
        kind: "local" as const,
        workspacePath: scope.workspacePath,
        ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}),
      },
      taskService,
      agentService: activeServices?.getOptional(IOrvletAgentService),
      sourceAvailability: "online" as const,
    };
  },
});

type ExposedServicePortHandle = {
  server: IChannelServer & { ready(): void };
  dispose(): void;
};

/**
 * Archived and deleted tasks lose their per-task browser profile (specs/browser-use.md, "Browser
 * profiles"). Main owns the partitions; a failed notification only leaves the profile until the
 * next release, so it never fails the task mutation.
 */
function releaseTaskBrowserProfiles(taskIds: readonly string[]): void {
  const ids = [...new Set(taskIds.filter((taskId) => taskId.trim().length > 0))];
  if (ids.length === 0) return;
  try {
    for (let index = 0; index < ids.length; index += 1000) {
      parentPort?.postMessage({
        type: HostResponseTypes.BrowserTaskProfilesRelease,
        taskIds: ids.slice(index, index + 1000),
      });
    }
  } catch {
    // Main is going away; the profile stays until the task is released again.
  }
}

function createControllerRoutedTaskService(
  base: IOrvletTaskService,
  attachmentScope: WindowHostAttachmentScope,
): IOrvletTaskService {
  const route = async (
    params: {
      taskId: string;
      workspacePath: string;
      workspaceIdentity?: string;
    },
    mutation:
      | { kind: "pin"; pinned: boolean }
      | { kind: "archive"; archived: boolean }
      | { kind: "delete" }
      | { kind: "mark-read"; expectedUnreadAt?: number }
      | { kind: "mark-unread" },
  ) =>
    windowHostControllerRuntime.service.mutateTask({
      address: await windowHostControllerRuntime.resolveTaskAddress({
        taskId: params.taskId,
        workspacePath: params.workspacePath,
        ...(params.workspaceIdentity ? { workspaceIdentity: params.workspaceIdentity } : {}),
        attachmentScope,
      }),
      mutation,
    });

  return new Proxy(base, {
    get(target, property, receiver) {
      if (property === "setTaskPinned") {
        return async (params: Parameters<IOrvletTaskService["setTaskPinned"]>[0]) => {
          const meta = await route(params, { kind: "pin", pinned: params.pinned });
          if (!meta) throw new Error("pin mutation after task Projects are missing");
          return meta;
        };
      }
      if (property === "archiveTask" || property === "unarchiveTask") {
        return async (
          params:
            | Parameters<IOrvletTaskService["archiveTask"]>[0]
            | Parameters<IOrvletTaskService["unarchiveTask"]>[0],
        ) => {
          const meta = await route(params, {
            kind: "archive",
            archived: property === "archiveTask",
          });
          if (!meta) throw new Error("archive mutation after task Projects are missing");
          if (property === "archiveTask") releaseTaskBrowserProfiles([params.taskId]);
          return meta;
        };
      }
      if (property === "deleteTask") {
        return async (params: Parameters<IOrvletTaskService["deleteTask"]>[0]) => {
          await route(params, { kind: "delete" });
          releaseTaskBrowserProfiles([params.taskId]);
        };
      }
      if (property === "deleteArchivedTasks") {
        return async (params: Parameters<IOrvletTaskService["deleteArchivedTasks"]>[0]) => {
          if (params.taskIds.length === 0) {
            return { deletedTaskIds: [], skippedTaskIds: [], failedTaskIds: [] };
          }
          const result = await windowHostControllerRuntime.service.deleteArchivedTasks({
            address: await windowHostControllerRuntime.resolveTaskAddress({
              workspacePath: params.workspacePath,
              workspaceIdentity: params.workspaceIdentity,
              taskId: params.taskIds[0]!,
              attachmentScope,
              allowMissingTask: true,
            }),
            taskIds: params.taskIds,
          });
          releaseTaskBrowserProfiles(result.deletedTaskIds);
          return result;
        };
      }
      if (property === "deleteArchivedTask") {
        return async (params: Parameters<IOrvletTaskService["deleteArchivedTask"]>[0]) => {
          const deleted = await windowHostControllerRuntime.service.deleteArchivedTask({
            address: await windowHostControllerRuntime.resolveTaskAddress({
              ...params,
              attachmentScope,
              allowMissingTask: true,
            }),
          });
          if (deleted) releaseTaskBrowserProfiles([params.taskId]);
          return deleted;
        };
      }
      if (property === "setTaskUnread") {
        return async (params: Parameters<IOrvletTaskService["setTaskUnread"]>[0]) => {
          const meta = await route(
            params,
            params.unread
              ? { kind: "mark-unread" }
              : {
                  kind: "mark-read",
                  ...(params.expectedUnreadAt != null
                    ? { expectedUnreadAt: params.expectedUnreadAt }
                    : {}),
                },
          );
          if (!meta) throw new Error("unread mutation after task Projects are missing");
          return meta;
        };
      }
      const value = Reflect.get(target, property, receiver) as unknown;
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

function exposeServicesOnMessagePort(
  port: Electron.MessagePortMain,
  services: ServiceCollection,
  deferInit: boolean,
  clientMode: OrvletAgentV4ClientMode = "desktop-continuous",
  attachmentScope: WindowHostAttachmentScope = { kind: "local" },
  capabilities?: HostRemoteConnectionCapabilities,
  accessMode: "interactive" | "read-only" = "interactive",
  leaseWorkspacePath?: string,
): ExposedServicePortHandle {
  const wrappedPort = wrapElectronPort(port);
  const protocol = new MessagePortProtocol(wrappedPort);
  // remote Models of Delayed Delivery Initialize: Distance construction takes time, if it is constructed Initialize,
  // renderer It will be requested immediately, but channel Not registered, resulting in "Unknown channel" Overtime errors.
  // attach Module re-use service is ready and new must be immediately started RPC MessagePort.
  logger.info(`creating ChannelServer (deferInit=${deferInit})`);
  const rawServer = new ChannelServer(protocol, "host", 1000, deferInit);
  const loggingServer = new LoggingChannelServer(rawServer, logRpc);
  const server =
    accessMode === "read-only"
      ? createTaskWindowReadOnlyLeaseChannelServer(loggingServer, { workspacePath: leaseWorkspacePath })
      : loggingServer;
  const agentService = services.getOptional(IOrvletAgentService);
  const connectionScope = agentService
    ? createOrvletAgentConnectionScope(agentService, {
        connectionId: `host-rpc-${randomUUID()}`,
        clientMode,
      })
    : undefined;
  services.register(IWindowControllerService, windowHostControllerRuntime.service);
  const controllerAttachment = windowHostControllerRuntime.createAttachmentService();
  const overrides = new Map<string, unknown>([
    [IWindowControllerService.channelName, controllerAttachment],
  ]);
  // The remote media must be attachment of clientMode Select the data page: Desktop use Host loopback Range, Keep the phone inline.
  const remoteMediaPreviewProxy =
    attachmentScope.kind === "remote" && clientMode === "desktop-continuous"
      ? capabilities?.remoteMediaPreviewFactory?.(attachmentScope)
      : undefined;
  if (remoteMediaPreviewProxy) {
    overrides.set(IMediaPreviewService.channelName, remoteMediaPreviewProxy.service);
  }
  const taskService = services.getOptional(IOrvletTaskService);
  if (taskService) {
    overrides.set(
      IOrvletTaskService.channelName,
      createControllerRoutedTaskService(taskService, attachmentScope),
    );
  }
  if (connectionScope) {
    overrides.set(IOrvletAgentService.channelName, connectionScope.service);
  }
  // Move to runner reads local projects: only the desktop window's own renderer may ask for it.
  const runnerHandoffOverride = runnerHandoffChannelOverride(clientMode);
  if (runnerHandoffOverride) {
    overrides.set(IRunnerHandoffService.channelName, runnerHandoffOverride);
  }
  if (serverWorkflowHost) {
    exposeServerWorkflowChannel(server, serverWorkflowHost.service, clientMode, attachmentScope.kind, accessMode);
  }
  services.exposeOnChannelServer(server, overrides);
  let disposed = false;
  let flowUpdateChain = Promise.resolve();
  const forwardFlowState = (state: "saturated" | "drained" | "closed") => {
    if (!connectionScope) return Promise.resolve();
    const update = flowUpdateChain.then(() => connectionScope.setTransportFlowState(state));
    flowUpdateChain = update.catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      if (state === "closed" && /disposed/i.test(message)) {
        // Expected during clean shutdown when the protocol client has already disposed.
        return;
      }
      logger.warn("failed to forward attachment connection flow state", {
        state,
        message,
      });
    });
    return update;
  };
  const flowStateDisposable = protocol.onFlowState((state) => {
    if (disposed) return;
    // MessagePort sideband has been protocol Layer and Uint8Array It’s just here; it’s only here owning scope
    // of edge Serial to CLI, cannot be by control object designated connectionId.
    void forwardFlowState(state).catch(() => {});
  });
  const handle: ExposedServicePortHandle = {
    server,
    dispose() {
      if (disposed) return;
      disposed = true;
      flowStateDisposable.dispose();
      controllerAttachment.dispose();
      void remoteMediaPreviewProxy?.dispose().catch((error: unknown) => {
        logger.warn("failed to dispose remote media preview proxy", error);
      });
      // close All received SAT/DRN after that; scope.dispose You will be sure again closed,
      // Never let it be late saturated in close after resurrection CLI pause state.
      void forwardFlowState("closed")
        .catch(() => {})
        .then(() => connectionScope?.dispose());
      rawServer.dispose();
      protocol.disconnect();
    },
  };
  port.once("close", () => handle.dispose());
  logger.info(`service connection ready mode=${clientMode}`);
  return handle;
}

const windowHostAttachmentRegistry = createWindowHostAttachmentRegistry<
  ServiceCollection,
  Electron.MessagePortMain,
  HostRemoteConnectionCapabilities
>({
  resolveScope: (scope: WindowHostAttachmentScope) => {
    if (scope.kind === "local") {
      if (!activeServices) {
        throw new Error("local services Not initiated yet");
      }
      return { services: activeServices, generation: 1 };
    }
    const session = windowRemoteConnectionRegistry.getSession(scope.remoteSessionId);
    if (!session) {
      throw new Error(
        `Not found a distance logical session, remoteSessionId=${scope.remoteSessionId}`,
      );
    }
    return {
      services: windowRemoteConnectionRegistry.resolveScopedServices(scope),
      generation: session.generation,
      capabilities: windowRemoteConnectionRegistry.resolveScopedCapabilities(scope),
    };
  },
  expose: ({ port, services, clientMode, scope, capabilities, accessMode, leaseWorkspacePath }) =>
    exposeServicesOnMessagePort(port, services, false, clientMode, scope, capabilities, accessMode, leaseWorkspacePath),
});

function logWindowHostTopology(reason: string): void {
  const stats = windowRemoteConnectionRegistry.getStats();
  logger.info(
    `window Host topology, reason=${reason}, pid=${process.pid}, connections=${stats.connectionCount}, logicalSessions=${stats.logicalSessionCount}, attachments=${windowHostAttachmentRegistry.size()}`,
  );
}

function disposeAttachedServicePorts(): void {
  windowHostAttachmentRegistry.dispose();
}

async function disposeHostResources(reason: string): Promise<HostShutdownResult> {
  artifactFileMainBridge.dispose();
  localRuntimePeers.dispose();
  credentialMainBridge.dispose();
  orvletEngineMainBridge.dispose();
  trainingAgentMainBridge.dispose();
  htmlPreviewMainBridge.dispose();
  computerUseMainBridge.dispose();
  databaseStartup?.dispose();
  pendingStartupAttachments.clear();
  if (hasDisposedHostResources) {
    return (
      (await disposeHostResourcesInFlight) ?? {
        exitCode: 0,
        failedPhases: [],
        timedOutPhases: [],
      }
    );
  }
  hasDisposedHostResources = true;
  mcpMilestoneLifetime.abort();
  mcpMilestones.close();

  disposeHostResourcesInFlight = (async () => {
    logger.info(`disposing host resources, reason=${reason}`);

    hostMemoryDiagnosticsLog.stop();
    disposeAttachedServicePorts();
    const workflowsToDispose = serverWorkflowHost;
    serverWorkflowHost = undefined;
    windowHostControllerRuntime.dispose();
    for (const key of Array.from(cronRunSubscriptions.keys())) {
      disposeCronRunSubscription(key);
    }
    cronCompletionLifecycleDisposable?.dispose();
    cronCompletionLifecycleDisposable = null;
    cronAutomationRepo.close();
    const councilHostToDispose = takeCouncilChannelHost();
    disposePullRequestWatchHost();
    if (activeSessionRealtimePort) {
      activeSessionRealtimePort.dispose();
      activeSessionRealtimePort = null;
    }

    const servicesToDispose = activeServices;
    activeServices = null;
    // Run remote registry disposal and local service disposal concurrently via Promise.allSettled
    // so a hung SSH/Docker disconnect cannot starve local CLI graceful cleanup; Main's opt-in
    // persistent provider-host keeper exception remains owned by Main and untouched.
    const shutdownResult = await runHostShutdownPhasesParallel(
      [
        [
          {
            name: "remote-registry-dispose",
            run: () => windowRemoteConnectionRegistry.dispose(),
            timeoutMs: 6_000,
          },
        ],
        ...(workflowsToDispose ? [[{
          name: "server-workflows-dispose",
          run: () => workflowsToDispose.dispose(),
          timeoutMs: 3_500,
        }]] : []),
        ...(councilHostToDispose
          ? [
              [
                {
                  name: "council-runtime-dispose",
                  run: () => councilHostToDispose.dispose(),
                  timeoutMs: 2_000,
                },
              ],
            ]
          : []),
        ...(servicesToDispose
          ? [
              [
                {
                  name: "service-dispose",
                  run: () => disposeServiceResourcesAndWait(servicesToDispose),
                  timeoutMs: 3_500,
                },
              ],
            ]
          : []),
      ],
      {
        phaseTimeoutMs: 5_000,
        log: (message, details) => logger.warn(message, details),
      },
    );
    if (shutdownResult.exitCode !== 0) {
      logger.warn("host resource cleanup completed with errors", {
        failedPhases: shutdownResult.failedPhases,
        reason,
        timedOutPhases: shutdownResult.timedOutPhases,
      });
    }
    return shutdownResult;
  })();

  const shutdownResult = await disposeHostResourcesInFlight;
  flushHostE2ECoverage((error) => {
    logger.warn("[e2e-coverage] host coverage flush failed", error);
  });
  return shutdownResult;
}

function disposeHostResourcesBestEffort(reason: string): void {
  if (hasDisposedHostResources) {
    return;
  }
  hasDisposedHostResources = true;
  mcpMilestoneLifetime.abort();
  mcpMilestones.close();
  localRuntimePeers.dispose();

  logger.info(`disposing host resources, reason=${reason}`);
  disposeAttachedServicePorts();
  void serverWorkflowHost?.dispose();
  serverWorkflowHost = undefined;
  windowHostControllerRuntime.dispose();
  for (const key of Array.from(cronRunSubscriptions.keys())) {
    disposeCronRunSubscription(key);
  }
  cronCompletionLifecycleDisposable?.dispose();
  cronCompletionLifecycleDisposable = null;
  cronAutomationRepo.close();
  disposePullRequestWatchHost();
  void windowRemoteConnectionRegistry.dispose();

  if (activeServices) {
    try {
      disposeServiceResources(activeServices);
    } catch (error) {
      logger.error("failed to dispose local services:", error);
    } finally {
      activeServices = null;
    }
  }

  if (activeSessionRealtimePort) {
    activeSessionRealtimePort.dispose();
    activeSessionRealtimePort = null;
  }
}

process.once("SIGTERM", () => {
  void disposeHostResources("SIGTERM").then(
    (result) => process.exit(result.exitCode),
    () => process.exit(1),
  );
});

process.once("SIGINT", () => {
  void disposeHostResources("SIGINT").then(
    (result) => process.exit(result.exitCode),
    () => process.exit(1),
  );
});

process.once("disconnect", () => {
  // parent IPC No one will be sent after disappearance Dispose; After the cleaning of the border must be clearly removed, avoiding Host The permanent.
  void disposeHostResources("disconnect").finally(() => process.exit(1));
});

process.once("exit", () => {
  disposeHostResourcesBestEffort("exit");
});

let handlingFatalUncaughtException = false;
process.on(
  "uncaughtException",
  createHostUncaughtExceptionHandler({
    onRecovered: (error, origin) => {
      const memoryUsage = process.memoryUsage();
      logger.warn("contained host allocation failure from native TLS callback", {
        arrayBuffers: memoryUsage.arrayBuffers,
        external: memoryUsage.external,
        heapUsed: memoryUsage.heapUsed,
        message: error.message,
        origin,
        rss: memoryUsage.rss,
      });
    },
    onFatal: (error, origin) => {
      if (handlingFatalUncaughtException) {
        process.exit(1);
      }
      handlingFatalUncaughtException = true;
      logger.error(`uncaughtException origin=${origin}:`, error);
      void disposeHostResources(`uncaughtException:${origin}`).finally(() => process.exit(1));
    },
  }),
);

parentPort.on("message", async (e: Electron.MessageEvent) => {
  const result = parseHostIncomingMessageEvent(e);
  if (!result.success) {
    logger.error("invalid parentPort message:", formatZodError(result.error));
    return;
  }

  const msg = result.data;
  const port = e.ports[0];
  if (msg.type === MCP_MILESTONE_PORT) {
    if (!port) return;
    if (!activeServices || mcpMilestoneLifetime.signal.aborted) port.close();
    else serveMcpMilestonePort(port, mcpMilestones, msg, mcpMilestoneLifetime.signal);
    return;
  }
  if (msg.type === HostMessageTypes.TaskWindowLookup) {
    void lookupTaskWindow(msg, (path) => activeServices && databaseStartup?.coordinator.snapshot.phase === "ready"
      ? windowHostControllerRuntime.loadedLocalSource(path) : null).then((response) => {
      if (response) parentPort.postMessage(response);
    }).catch(() => {
      // A closed parent port does not turn a read-only lookup into a Host failure.
    });
    return;
  }
  if (msg.type === HostMessageTypes.AutomationWebhookSecretRequest) {
    const owner = activeServices;
    const credentials = owner?.getOptional(ICredentialService);
    if (!credentials) { try { parentPort.postMessage({ type: HostResponseTypes.AutomationWebhookSecretResult, requestId: msg.requestId, secret: null }); } catch { /* The requesting owner has closed. */ } return; }
    void resolveAutomationWebhookSecret(msg, {
      readAutomation: (id) => cronAutomationRepo.get(id),
      loadCredential: (key) => credentials.load(key),
      isAvailable: () => activeServices === owner && !hasDisposedHostResources,
    }).then((reply) => { try { parentPort.postMessage(reply); } catch { /* The requesting owner has closed. */ } });
    return;
  }
  if (msg.type === HostMessageTypes.AutomationLinearIssuesRequest) {
    // Linear label triggers (specs/linear-issue-tasks.md): this Host holds the key and reads the page.
    const owner = activeServices;
    const poll = owner ? getHostLinearLabelPoll(owner) : undefined;
    void resolveAutomationLinearIssues(msg, {
      readAutomation: (id) => cronAutomationRepo.get(id),
      ...(poll ? { pollLabel: (trigger: { label: string; teamKey: string }) => poll.pollLabel(trigger) } : {}),
      isAvailable: () => activeServices === owner && !hasDisposedHostResources,
    }).then((reply) => { try { parentPort.postMessage(reply); } catch { /* The requesting owner has closed. */ } });
    return;
  }
  if (msg.type === HostMessageTypes.CredentialCipherResult) {
    credentialMainBridge.handleResult(msg);
    return;
  }
  if (msg.type === HostMessageTypes.OrvletEnginePowerPolicy) {
    orvletEngineMainBridge.handlePower(msg.policy ?? undefined);
    return;
  }
  if (msg.type === HostMessageTypes.OrvletEngineResult) {
    orvletEngineMainBridge.handleResult(msg);
    return;
  }
  if (msg.type === HostMessageTypes.TrainingAgentResult) {
    trainingAgentMainBridge.handleResult(msg);
    return;
  }
  if (msg.type === HostMessageTypes.HtmlPreviewResult) {
    htmlPreviewMainBridge.handleResult(msg);
    return;
  }
  if (msg.type === HostMessageTypes.DatabaseStartupControl) {
    if (msg.control.action === "snapshot") databaseStartup?.coordinator.publish();
    else if (msg.control.action === "retry")
      void databaseStartup?.coordinator.retry(msg.control.attemptId);
    return;
  }

  if (msg.type === HostMessageTypes.ResourceUsageSnapshotRequest) {
    void hostResourceUsageResponder.handleRequest(msg);
    return;
  }
  if (msg.type === HostMessageTypes.ResourceUsageSnapshotCancel) {
    hostResourceUsageResponder.cancelRequest(msg.requestId);
    return;
  }

  if (msg.type === HostMessageTypes.ArtifactFileRegisterResult) {
    artifactFileMainBridge.result(msg);
    return;
  }

  if (msg.type === HostMessageTypes.LocalMediaPreviewPathAuthorizeResult) {
    const pending = pendingLocalMediaPreviewPathAuthorizations.get(msg.requestId);
    if (!pending) return;
    pendingLocalMediaPreviewPathAuthorizations.delete(msg.requestId);
    if (msg.ok && msg.path) {
      logger.info("local media preview path authorization OK");
      pending.resolve(msg.path);
    } else {
      pending.reject(new Error(msg.error ?? "Local Video Preview Route Licensed Failure"));
    }
    return;
  }

  if (msg.type === HostMessageTypes.CronRun) {
    if (databaseStartup?.coordinator.snapshot.phase !== "ready") {
      parentPort.postMessage({
        type: HostResponseTypes.CronRunResult,
        runId: msg.runId,
        ok: false,
        error: "Local database startup is not ready",
        failureKind: "transient",
      });
      return;
    }
    void (async () => {
      try {
        const dispatchResult = await dispatchCronRun({
          ...msg,
          mode: msg.mode as OrvletTaskMode | undefined,
        });
        parentPort.postMessage({
          type: HostResponseTypes.CronRunResult,
          runId: msg.runId,
          ok: true,
          ...dispatchResult,
        });
      } catch (error) {
        parentPort.postMessage({
          type: HostResponseTypes.CronRunResult,
          runId: msg.runId,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
          ...(error instanceof CronRunDeferredError
            ? { failureKind: "deferred" as const, retryAt: error.retryAt }
            : error instanceof CronRunPermanentSetupError
              ? { failureKind: "permanent" as const }
              : { failureKind: error instanceof ScheduledAdmissionUncertainError ? "uncertain" : error instanceof RemoteHostNotConnectedError ? "missed" : "transient" }),
        });
      }
    })();
    return;
  }

  if (msg.type === HostMessageTypes.ComputerUseExecuteResult) {
    computerUseMainBridge.handleResult({ requestId: msg.requestId, result: msg.result });
    return;
  }

  if (msg.type === HostMessageTypes.SystemEnding) {
    // Restore records of persistent coding-agent panes (specs/agent-pane-restart-restore.md).
    const terminals = activeServices?.getOptional(ITerminalService) as
      | { saveAgentPaneRestore?: (reason: "shutdown" | "quit") => Promise<void> }
      | undefined;
    void (terminals?.saveAgentPaneRestore?.(msg.reason) ?? Promise.resolve())
      .then(() => logger.info(`system ending (${msg.reason}): agent pane restore records saved`))
      .catch((error: unknown) => logger.warn("saving agent pane restore records failed:", error));
    return;
  }

  if (msg.type === HostMessageTypes.PowerResumed) {
    // The Mac woke (specs/interrupted-turns.md): the agents that own running turns decide what stalled.
    void (activeServices?.getOptional(IOrvletAgentService)?.notifyPowerResumed?.({
      resumedAtMs: msg.resumedAtMs,
      ...(msg.suspendedAtMs !== undefined ? { suspendedAtMs: msg.suspendedAtMs } : {}),
    }) ?? Promise.resolve(0))
      .then((notified) => logger.info(`power resumed: notified ${notified} agent process(es)`))
      .catch((error: unknown) => logger.warn("power resume forwarding failed:", error));
    return;
  }

  if (msg.type === HostMessageTypes.ComputerUseStop) {
    void computerUseMainBridge.handleStop({
      sessionId: msg.sessionId,
      ...(msg.turnId ? { turnId: msg.turnId } : {}),
    });
    return;
  }

  if (msg.type === HostMessageTypes.BrowserExecuteResult) {
    // main of WebContentsView+CDP executed browser Command, according to requestId Connected back bridge of pending.
    void browserControlMainBridge.handleResult({
      requestId: msg.requestId,
      result: msg.result,
    });
    return;
  }

  if (msg.type === HostMessageTypes.BrowserAttentionSignal) {
    // main trusted window/tab attention facts for a supervised browser session (row 1531).
    browserAttentionHostBridge.handleSignal(msg);
    return;
  }

  if (msg.type === HostMessageTypes.BrowserAttentionWindow) {
    // main native window attention, fanned out to every supervised session of the window.
    browserAttentionHostBridge.handleWindow(msg);
    return;
  }

  if (msg.type === HostMessageTypes.BrowserAttentionControl) {
    // The user's deliberate supervision control with Main's live facts snapshot (row 1531).
    browserAttentionHostBridge.handleControl(msg);
    return;
  }

  if (msg.type === HostMessageTypes.Dispose) {
    // main Process Notification Cleaning (window closed) / app when to leave)
    // This must await completion of the unified resource clean-up (including stride-backs) before the process is withdrawn; main There is a violent murder on the side timer to the bottom.
    const result = await disposeHostResources("parent dispose");
    process.exit(result.exitCode);
    return;
  }

  if (msg.type === HostMessageTypes.Broadcast) {
    return;
  }

  if (msg.type === HostMessageTypes.SessionMessageDeliver) {
    const orvletTaskService = sessionMailboxService(msg.remoteRoute);
    if (!orvletTaskService) {
      parentPort.postMessage({
        type: HostResponseTypes.SessionMessageDeliverResult,
        result: {
          error: "Orvlet task service is not initialized.",
          messageId: msg.request.messageId,
          requestId: msg.request.requestId,
          sessionId: msg.request.fromSessionId,
          status: "failed",
        },
      });
      return;
    }

    void orvletTaskService
      .deliverSessionMessage(msg.request)
      .then((deliveryResult) => {
        parentPort.postMessage({
          type: HostResponseTypes.SessionMessageDeliverResult,
          result: deliveryResult,
        });
      })
      .catch((error) => {
        parentPort.postMessage({
          type: HostResponseTypes.SessionMessageDeliverResult,
          result: {
            error: error instanceof Error ? error.message : String(error),
            messageId: msg.request.messageId,
            requestId: msg.request.requestId,
            sessionId: msg.request.fromSessionId,
            status: "failed",
          },
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.SessionMessageDeliveryResult) {
    const orvletTaskService = sessionMailboxService(msg.remoteRoute);
    if (!orvletTaskService) {
      logger.warn(
        "session message delivery result received before Orvlet task service initialized",
      );
      return;
    }
    void orvletTaskService.sendSessionMessageDeliveryResult(msg.result).catch((error) => {
      logger.warn("failed to forward session message delivery result:", error);
    });
    return;
  }

  if (msg.type === HostMessageTypes.ProviderProvisioningExecute) {
    const session = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
    if (
      !session ||
      !session.workspaceIdentity ||
      buildRemoteEnvironmentKey(session.target) !== msg.environmentKey
    ) {
      parentPort.postMessage({
        type: HostResponseTypes.ProviderProvisioningExecutionResult,
        requestId: msg.requestId,
        environmentKey: msg.environmentKey,
        status: "failed",
        error: "Remote Environment registration has failed",
      });
      return;
    }
    const scope = {
      kind: "remote",
      remoteSessionId: session.remoteSessionId,
      workspacePath: session.workspacePath ?? "/",
      workspaceIdentity: session.workspaceIdentity,
    } as const;
    void Promise.resolve()
      .then(() =>
        (() => {
          const provisioningService = getRemoteProviderProvisioningExecutor(
            windowRemoteConnectionRegistry.resolveScopedServices(scope),
          );
          if (!provisioningService) {
            throw new Error("Remote Environment Not supported Provider Provisioning");
          }
          return provisioningService.syncLocalToRemote();
        })(),
      )
      .then((result) => {
        parentPort.postMessage({
          type: HostResponseTypes.ProviderProvisioningExecutionResult,
          requestId: msg.requestId,
          environmentKey: msg.environmentKey,
          status: result.status,
          ...(result.errorMessage ? { error: result.errorMessage } : {}),
        });
      })
      .catch((error: unknown) => {
        parentPort.postMessage({
          type: HostResponseTypes.ProviderProvisioningExecutionResult,
          requestId: msg.requestId,
          environmentKey: msg.environmentKey,
          status: "failed",
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.ConnectRemoteWorkspace) {
    const workspacePath = msg.workspacePath ?? "/";
    const workspaceIdentity =
      msg.workspaceIdentity ?? buildRemoteWorkspaceIdentity(workspacePath, msg.target);
    logger.info(
      `connecting window-scoped remote source, requestId=${msg.requestId}, target=${formatRemoteTargetForLog(msg.target)}`,
    );
    void remoteConnectionProgressContext
      .run(msg.requestId, () =>
        windowRemoteConnectionRegistry.connect({
          requestId: msg.requestId,
          target: msg.target,
          remoteAssets: msg.remoteAssets,
          workspacePath,
          workspaceIdentity,
        }),
      )
      .then(async (descriptor) => {
        const replacedOfflineSessions = windowRemoteConnectionRegistry
          .listSessions()
          .filter(
            (session) =>
              session.remoteSessionId !== descriptor.remoteSessionId &&
              session.state === "disconnected" &&
              session.workspacePath === descriptor.workspacePath &&
              session.workspaceIdentity === descriptor.workspaceIdentity,
          );
        for (const replaced of replacedOfflineSessions) {
          if (replaced.workspacePath && replaced.workspaceIdentity) {
            const previousScope = {
              kind: "remote",
              remoteSessionId: replaced.remoteSessionId,
              workspacePath: replaced.workspacePath,
              workspaceIdentity: replaced.workspaceIdentity,
            } as const;
            const nextScope = {
              kind: "remote",
              remoteSessionId: descriptor.remoteSessionId,
              workspacePath: replaced.workspacePath,
              workspaceIdentity: replaced.workspaceIdentity,
            } as const;
            try {
              const services = windowRemoteConnectionRegistry.resolveScopedServices(nextScope);
              await windowHostControllerRuntime.replaceDisconnectedSource(previousScope, {
                scope: nextScope,
                taskService: services.get(IOrvletTaskService),
                sourceAvailability: "online",
              });
            } catch (error) {
              // source Connected but task-index Not to go back when not to read transport, The previous generation cannot be removed
              // Unline reliable projections. Controller will be retained pending replacement, followed query Successfully replaced atoms.
              logger.warn("failed to atomically replace disconnected Controller source", error);
            }
          }
          windowHostAttachmentRegistry.detachRemoteSessionAttachments(replaced.remoteSessionId);
          await windowRemoteConnectionRegistry.disposeSession(replaced.remoteSessionId);
          // Replacement of the old remoteSessionId No longer can attachment; Sync cleaning Main port request correlation,
          // But not to Renderer Fake a new transport failure.
          parentPort.postMessage({
            type: HostResponseTypes.RemoteWorkspaceClosed,
            remoteSessionId: replaced.remoteSessionId,
            reason: "disposed",
          });
        }
        parentPort.postMessage({
          type: HostResponseTypes.RemoteWorkspaceConnected,
          requestId: msg.requestId,
          descriptor,
        });
        logWindowHostTopology("remote-connected");
      })
      .catch((error) => {
        parentPort.postMessage({
          type: HostResponseTypes.RemoteWorkspaceConnectFailed,
          requestId: msg.requestId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    return;
  }

  if (msg.type === HostMessageTypes.CancelRemoteWorkspaceConnect) {
    windowRemoteConnectionRegistry.cancelConnect(msg.requestId);
    return;
  }

  if (msg.type === HostMessageTypes.BindRemoteWorkspaceContext) {
    const previous = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
    let workspaceReady: Promise<void>;
    try {
      workspaceReady = windowRemoteConnectionRegistry.bindWorkspaceContext({
        remoteSessionId: msg.remoteSessionId,
        workspacePath: msg.workspacePath,
        workspaceIdentity: msg.workspaceIdentity,
      });
    } catch (error) {
      logger.warn(
        `failed to bind remote workspace context, remoteSessionId=${msg.remoteSessionId}`,
        error,
      );
      return;
    }
    const current = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
    if (current) {
      // scope generation After the change, the old Renderer/The Phone attachment Not to keep on the distance IO facade.
      windowHostAttachmentRegistry.detachStaleRemoteSessionAttachments(
        msg.remoteSessionId,
        current.generation,
      );
    }
    void workspaceReady.catch((error) => {
      logger.warn(
        `failed to prepare bound remote workspace, remoteSessionId=${msg.remoteSessionId}`,
        error,
      );
    });
    if (previous?.workspacePath && previous.workspaceIdentity) {
      windowHostControllerRuntime.removeSource({
        kind: "remote",
        remoteSessionId: msg.remoteSessionId,
        workspacePath: previous.workspacePath,
        workspaceIdentity: previous.workspaceIdentity,
      });
    }
    logger.info(
      `bound remote workspace context, remoteSessionId=${msg.remoteSessionId}, workspacePath=${msg.workspacePath}`,
    );
    return;
  }

  if (msg.type === HostMessageTypes.DisposeRemoteWorkspaceSession) {
    const disposedSession = windowRemoteConnectionRegistry.getSession(msg.remoteSessionId);
    windowHostAttachmentRegistry.detachRemoteSessionAttachments(msg.remoteSessionId);
    void windowRemoteConnectionRegistry
      .disposeSession(msg.remoteSessionId)
      .then(() => {
        if (disposedSession?.workspacePath && disposedSession.workspaceIdentity) {
          windowHostControllerRuntime.removeSource({
            kind: "remote",
            remoteSessionId: msg.remoteSessionId,
            workspacePath: disposedSession.workspacePath,
            workspaceIdentity: disposedSession.workspaceIdentity,
          });
        }
        parentPort.postMessage({
          type: HostResponseTypes.RemoteWorkspaceClosed,
          remoteSessionId: msg.remoteSessionId,
          reason: "disposed",
        });
        logWindowHostTopology("remote-session-disposed");
      })
      .catch((error) => {
        logger.warn(
          `failed to dispose remote logical session, remoteSessionId=${msg.remoteSessionId}`,
          error,
        );
      });
    return;
  }

  if (msg.type === HostMessageTypes.AttachServicePort) {
    if (!port) {
      logger.error("attach-service-port message missing MessagePort");
      return;
    }
    if (msg.scope.kind === "local" && databaseStartup?.coordinator.snapshot.phase !== "ready") {
      // refresh/The Phone attachment Repeat the same Host, Wait for existing preparations, not to start the second executive.
      pendingStartupAttachments.set(msg.attachmentId, () => {
        windowHostAttachmentRegistry.attach({ ...msg, port });
      });
      port.once("close", () => pendingStartupAttachments.delete(msg.attachmentId));
      return;
    }
    try {
      if (msg.scope.kind === "remote") {
        // Bind and Attach shared parentPort, but WSL The previous generation workspace release Maybe it is still on the way.
        // The possession has been transferred port Waiting Host within generation barrier, Avoid the new attachment Walk over the old runtime and cleaning.
        await windowRemoteConnectionRegistry.waitForScopedServices(msg.scope);
      }
      windowHostAttachmentRegistry.attach({
        requestId: msg.requestId,
        attachmentId: msg.attachmentId,
        clientMode: msg.clientMode,
        scope: msg.scope,
        accessMode: msg.accessMode,
        ...(msg.leaseWorkspacePath ? { leaseWorkspacePath: msg.leaseWorkspacePath } : {}),
        port,
      });
      logger.info(
        `attached scoped service port, attachmentId=${msg.attachmentId}, scope=${msg.scope.kind}, clientMode=${msg.clientMode}, accessMode=${msg.accessMode ?? "interactive"}`,
      );
      logWindowHostTopology("attachment-added");
    } catch (error) {
      // by trans logical session or old identity of port If the exposure continues, the remote request will be directed to error source.
      // scope Test failure must close the transferred port and clearly record, prohibited return active local services.
      rejectUnavailableAttachedServicePort(port, false);
      logger.warn(`failed to attach scoped service port, attachmentId=${msg.attachmentId}`, error);
    }
    return;
  }

  if (msg.type === HostMessageTypes.LocalRuntimeOwnerResult) {
    localRuntimePeers.handleOwnerResult(msg, port);
    return;
  }
  if (msg.type === HostMessageTypes.LocalRuntimeOwnerLost) {
    localRuntimePeers.handleOwnerLost(msg);
    return;
  }
  if (msg.type === HostMessageTypes.LocalRuntimePeerAttach) {
    if (!port) return;
    localRuntimePeers.servePeer(msg, port, activeServices?.getOptional(IOrvletAgentService));
    return;
  }

  if (msg.type === HostMessageTypes.DetachServicePort) {
    pendingStartupAttachments.delete(msg.attachmentId);
    windowHostAttachmentRegistry.detach(msg.attachmentId);
    logger.info(`detached service port, attachmentId=${msg.attachmentId}`);
    logWindowHostTopology("attachment-removed");
    return;
  }

  if (!port) {
    return;
  }

  if (msg.type === HostMessageTypes.InitLocal) {
    orvletEngineMainBridge.handlePower(msg.orvletEnginePowerPolicy ?? undefined);
    if (!port) {
      logger.error("init-local message missing MessagePort");
      return;
    }
    if (databaseStartup) {
      port.close();
      databaseStartup.coordinator.publish();
      return;
    }
    logger.info("[startup-timing] init-local received");
    let basePortClosed = false;
    port.once("close", () => {
      basePortClosed = true;
    });
    databaseStartup = createHostDatabaseStartup({
      startupId: msg.databaseStartupId,
      cwd: msg.agentSpawnFallbackCwd ?? process.cwd(),
      workingDirectories:
        msg.agentWarmupTargets?.map((target) => target.workspacePath) ??
        (msg.workspacePath ? [msg.workspacePath] : []),
      env: msg.runtimeProcessEnvPatch,
      publish: (state) => {
        parentPort?.postMessage({ type: HostResponseTypes.DatabaseStartupState, state });
        if (state.phase === "ready") {
          // A restart follows recorded runner tasks again and never starts one twice.
          void runnerCronRuns.reconcile().catch((error: unknown) => logger.warn("runner automation runs could not be reconciled", error));
          void cronAutomationRepo
            .hasAny()
            .then((present) => {
              if (present) postAutomationsPresent();
            })
            .catch((error: unknown) => logger.warn("could not check whether automations exist", error));
          for (const attach of pendingStartupAttachments.values()) {
            try {
              attach();
            } catch (error) {
              logger.warn("startup attachment failed", error);
            }
          }
          pendingStartupAttachments.clear();
        }
      },
      trace: (step) => logger.info(`[startup-timing] ${step}`),
      onFailure: (error) =>
        logger.error(
          `local database startup failed attempt=${databaseStartup?.coordinator.snapshot.attemptId}`,
          error,
        ),
      initializeServices: async () => {
        logger.info("initializing local services");
        activeSessionRealtimePort = createTaskRealtimeBridgeForHostInit(msg, parentPort);
        const baseSettingService = createSettingService();
        const settingService: ISettingService = {
          ...baseSettingService,
          async update(patch) {
            await baseSettingService.update(patch);
            if ("dynamicWorkflowsEnabled" in patch) {
              void serverWorkflowHost?.reconcileAll();
            }
          },
        };
        const hostApiNetworkTransport = createHostApiNetworkTransport(async () => {
          const settings = await settingService.get();
          return {
            httpProxy: settings.httpProxy,
            noProxy: settings.httpProxyNoProxy,
            caCertPath: settings.httpProxyCaCertPath,
            ...hostProxyExtrasFromSettings(settings),
          };
        });
        // Account connectors (specs/account-connectors.md): this Host owns the accounts file and
        // their secrets; the agent reaches them only through its own workspace binding.
        accountConnectorsHost?.dispose();
        accountConnectorsHost = createAccountConnectorsHost({
          dataRoot: getOrvletDataRootDir(),
          credentials: createCredentialService({ encryption: credentialMainBridge }),
          fetch: hostApiNetworkTransport.fetch,
          isOffline: async () => Boolean((await settingService.get()).offlineMode),
          logger,
        });
        const accountConnectorAgentHost = accountConnectorsHost.handleAgentRequest;
        const accountConnectorSummaries = accountConnectorsHost.summariesFor;
        // Optional CalDAV calendar accounts (specs/caldav-calendar-accounts.md, row 3239): owned by
        // this Local Host; saving or reading state makes no request.
        calDavHost?.dispose();
        calDavHost = createCalDavHost({
          dataRoot: getOrvletDataRootDir(),
          credentials: createCredentialService({ encryption: credentialMainBridge }),
          fetch: hostApiNetworkTransport.fetch,
          isOffline: async () => Boolean((await settingService.get()).offlineMode),
          logger,
        });
        hostRuntimeScaling?.dispose();
        const scalingAdapter = createHostRuntimeScalingAdapter({
          runtimeProcessEnvPatch: msg.runtimeProcessEnvPatch,
          logger,
          getLocalServices: () => activeServices,
        });
        hostRuntimeScaling = scalingAdapter;
        const services = await initializeHostApiNetworkTransportOwner({
          transport: hostApiNetworkTransport,
          log: (message, details) => logger.warn(message, details),
          establishOwner: () => {
            try {
              const runtimeScalingController = scalingAdapter.boot(msg.runtimeProcessEnvPatch);
              const initializedServices = createLocalServices({
                runtimeScalingController,
                credentialEncryption: credentialMainBridge,
                accountConnector: accountConnectorAgentHost,
                accountConnectorSummaries,
                parentPort,
                settingService,
                hostApiNetworkTransport,
                authorizeLocalMediaPreviewPath,
                registerArtifactFileMount: artifactFileMainBridge.register,
                getLocalTaskImportLease: (target) => {
                  if (!activeServices || databaseStartup?.coordinator.snapshot.phase !== "ready" ||
                    (target.workspaceIdentity?.trim() || target.workspacePath) !== target.workspacePath) return null;
                  return windowHostControllerRuntime.loadedLocalSource(target.workspacePath)?.token ?? null;
                },
                runtimeProcessEnvPatch: msg.runtimeProcessEnvPatch,
                agentRuntimeContext: {
                  runtimeSurface: "desktop_local_host",
                },
                localRuntimePeers: msg.localRuntimeOwnership ? localRuntimePeers.broker : undefined,
                serviceAuthorityMode: "desktop-local",
                orvletAgentSpawnFallbackCwd: msg.agentSpawnFallbackCwd,
                orvletBuiltinProviderConfigFilePath: msg.orvletBuiltinProviderConfigFilePath,
                processLifecycleReporter: runtimeProcessLifecycleReporter,
                taskRuntimeReporter: runtimeTaskReporter,
                publishMcpMilestone,
                // A task created a pull request: watch its end for Auto-archive (specs/session-pull-request-links.md).
                onTaskPullRequestsLinked: async (event) => {
                  await pullRequestWatchHost?.adoptLinkedPullRequests(event);
                },
                forwardSessionMessageSendRequested: (request) => {
                  parentPort?.postMessage({
                    type: HostResponseTypes.SessionMessageSendRequested,
                    request,
                  });
                },
                onAutomationManualRunRequested: dispatchManualAutomationRun,
                onAutomationCreated: postAutomationsPresent,
                onProviderProvisioningSourceChanged: (trigger) => {
                  parentPort?.postMessage({
                    type: HostResponseTypes.ProviderProvisioningSourceChanged,
                    trigger,
                  });
                },
                // browser-use: agent of interaction/browserExecute by orvletAgentService Turn to this executor,
                // Again by parentPort to main of WebContentsView+CDP to execute.
                browserControlExecutor: browserControlMainBridge,
                // Supervised browser sessions (specs/browser-use.md, "Attention supervision
                // (row 1531)"): the Local Host owner admitted against before dispatch.
                browserAttentionOwner: browserAttentionHostBridge.owner,
                // Computer Use: interaction/computerUseExecute → Main → native helper.
                computerUseExecutor: computerUseMainBridge,
                // Orvlet Engine: provider requests and Local models → Main → engine process.
                orvletEngine: orvletEngineMainBridge,
                trainingAgent: trainingAgentMainBridge,
                htmlPreview: htmlPreviewMainBridge,
                subscribePowerPolicy: (listener) => orvletEngineMainBridge.onPower(listener),
                // Keep terminals running after quit (specs/persistent-terminals.md); used only while
                // the setting is on.
                terminalHost: resolveDesktopTerminalHostConfig(),
                // A prevent-sleep terminal profile holds the same Main power-save blocker as a scheduled run.
                terminalKeepAwake: (holdId, active) => postCronRunActivity(holdId, active),
                // Row #3401: validate and retain bounded OSC 7577 terminal program-resume coordinates without logging tokens.
                onTerminalOsc7577Resume: (event) => {
                  terminalOsc7577Bridge.handleResume(event);
                },
              });
              activeServices = initializedServices;
              return initializedServices;
            } catch (error) {
              scalingAdapter.dispose();
              if (hostRuntimeScaling === scalingAdapter) {
                hostRuntimeScaling = null;
              }
              throw error;
            }
          },
        });
        const orvletTaskService = services.getOptional(IOrvletTaskService);
        if (orvletTaskService) {
          const reportingOrvletTaskService = createReportingRemoteOrvletTaskService(
            orvletTaskService,
            {
              // Local turns are counted and named by the task-index turn tracker (`localTurnCount`
              // / `localTurnTitles`), so the prompt RPC does not count them a second time.
              reportRunningPromptCount: false,
            },
          );
          services.register(IOrvletTaskService, reportingOrvletTaskService);
        }
        // After the reporting task service is registered, so follow-ups use the same task path.
        // The account connectors created above for this start stay (disposing them here left
        // `accountConnectorsHost` null and failed every service start).
        disposeTaskFollowUpHosts();
        pullRequestWatchHost = createPullRequestWatchHost({ services, logger, publishMcpMilestone });
        if (pullRequestWatchHost) {
          services.register(
            IPullRequestWatchService,
            toPublicPullRequestWatchService(pullRequestWatchHost),
          );
        }
        await serverWorkflowHost?.dispose();
        serverWorkflowHost = createServerWorkflowHost({
          dataRoot: getOrvletDataRootDir(),
          enabled: async () => resolveDynamicWorkflowClientConfig({
            env: process.env, settingEnabled: (await settingService.get()).dynamicWorkflowsEnabled,
          }).enabled,
          webhookAllowed: async () => isManagedFeatureAllowed((await loadManagedRequirements()).requirements, "webhookIntake"),
          reportFailure: () => logger.warn("A server workflow source could not refresh."),
        });
        remoteFilesHost = createRemoteFilesHost({ dataRoot: getOrvletDataRootDir(), logger });
        services.register(IRemoteFilesService, remoteFilesHost.service);
        cronCompletionLifecycleDisposable?.dispose();
        cronCompletionLifecycleDisposable = services.getOptional(IOrvletAgentService)?.onAgentRuntimeLifecycle?.(() => {
          void reconcileOutstandingCronContextRuns().catch(error => logger.warn("Scheduled completion recovery failed",error));
        }) ?? null;
        void reconcileOutstandingCronContextRuns().catch(error => logger.warn("Scheduled completion recovery failed",error));
        services.register(IAccountConnectorsService, accountConnectorsHost.service);
        services.register(ICalDavService, calDavHost.service);
        councilChannelHost = createLocalHostCouncilChannelService({
          logger: createServiceLogger("LocalHostCouncilChannelService"),
          // Real macOS power/thermal feed for the council header pill (specs/council-r7-seat2-live-desktop-wiring.md).
          ...(process.platform === "darwin" ? { powerSampler: { intervalMs: 30_000, profile: "balanced" as const } } : {}),
        });
        services.register(ICouncilChannelService, councilChannelHost.service);
        services.register(ICouncilRuntimeHub, councilChannelHost.hub);
        services.register(INativeRetrievalBridgeService, councilChannelHost.retrievalBridge);
        hasDisposedHostResources = false;
        disposeHostResourcesInFlight = null;
        const agentWarmupTargets =
          msg.agentWarmupTargets && msg.agentWarmupTargets.length > 0
            ? msg.agentWarmupTargets
            : msg.workspacePath
              ? [
                  {
                    workspacePath: msg.workspacePath,
                    ...(msg.workspaceIdentity ? { workspaceIdentity: msg.workspaceIdentity } : {}),
                  },
                ]
              : [];
        // Main Pre-heating restrictions have been set in the latest order of use 3 One of them; Host This must be clearly consumed
        // Fixed lists, not allowed to follow task-list observer Re-crypt expansion, nor can it be supplemented due to individual failure scanning.
        agentWarmupTargets.forEach((target, index) => {
          warmUpOrvletAgent(
            services,
            target,
            `local host init (${index + 1}/${agentWarmupTargets.length})`,
          );
        });
        logger.info("exposing services on ChannelServer...");
        if (!basePortClosed)
          windowHostAttachmentRegistry.attach({
            requestId: `init-local-${randomUUID()}`,
            attachmentId: `base-${randomUUID()}`,
            clientMode: "desktop-continuous",
            scope: { kind: "local" },
            port,
          });
        logWindowHostTopology("base-attachment-ready");
        logger.info("local services ready, all channels registered");
      },
    });
    await databaseStartup.coordinator.start();
  }
});

async function resolveLocalDynamicWorkflowMode(): Promise<string> {
  let settingEnabled: boolean | undefined;
  try {
    settingEnabled = (await createSettingService().get()).dynamicWorkflowsEnabled;
  } catch (error) {
    // Fail closed: a remote Host must not get workflows the local setting may have turned off.
    logger.warn("dynamic workflow setting read failed; remote Host gets the disabled mode", error);
    settingEnabled = false;
  }
  return resolveDynamicWorkflowClientConfig({ env: process.env, settingEnabled }).mode;
}

async function setupRemoteConnection(
  target: RemoteTarget,
  remoteAssets: RemoteAssetDirs,
  remoteRuntimeNetwork: RemoteRuntimeNetworkOptions | undefined,
  onDidRemoteClose: (exitCode: number) => void,
  deployLockMode: DeployLockMode = "remote",
  signal?: AbortSignal,
  onKeeperInfo?: (info: { resumed: boolean; detachedMs?: number }) => void,
): Promise<HostRemoteConnection> {
  // Delayed charging remote backend, avoid local Under the model ssh2 Depending on the chain asar After the collapse
  const { createRemoteBackend, connectRemote, pickRemoteRuntimeEnv, deriveKeeperKey } =
    await import("@orvlet/server/remote");
  const backend = await createRemoteBackend(target, { signal });
  // An SSH connection keeps its remote server running when the app disconnects, sleeps or quits, and
  // rejoins it on the next connection (specs/ssh-remote-workspaces.md). One keeper per SSH connection
  // group, so workspaces on the same host, port, user and route share it as they share the Host.
  const keeperKey =
    target.kind === "ssh" && process.env[ORVLET_SSH_KEEPER_ENV] !== "0"
      ? deriveKeeperKey(`${hostname()}:${userInfo().username}`, buildSshRemoteHostKey(target))
      : undefined;
  const connection = await connectRemote(backend, {
    ...(keeperKey ? { keeperKey, onKeeperInfo: (info) => onKeeperInfo?.(info) } : {}),
    ...remoteAssets,
    remoteRuntimeNetwork,
    signal,
    // SSH/Docker The Distance server by host process Starts separately and cannot rely on the desktop main the environmental heritage.
    // Here is the display translation compilation period version, to avoid leak imports after generating naked ORVLET_VERSION Reference Causes SSH Initiation directly ReferenceError.
    appVersion: ORVLET_VERSION,
    // The Distance orvlet-server/agent It is an independent process and cannot be inherited host The test/Production endpoint The choice.
    // It is only communicated server The list of open environmental variables is permitted to avoid credential/token Take the remote machine.
    remoteRuntimeEnv: {
      ...pickRemoteRuntimeEnv(process.env),
      // The remote Host follows this desktop's resolved dynamic workflow mode (development override,
      // else the "Allow dynamic workflows" setting) as of this connection (specs/dynamic-workflows.md).
      [ORVLET_DYNAMIC_WORKFLOW_MODE_ENV]: await resolveLocalDynamicWorkflowMode(),
    },
    // SSH by window level registry Repeated and the rest transport Keeping the distance connector The lock itself.
    deployLockMode,
    onDidRemoteClose: ({ code }) => {
      onDidRemoteClose(code);
    },
  });
  return { ...connection, backend };
}
