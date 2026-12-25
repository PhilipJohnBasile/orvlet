import type { ArtifactFileMountSources } from "@orvlet/shared/artifact-file-mount";
/* eslint-disable max-lines -- The host process uniformly handles the main↔host lifecycle, logging and the Orvlet agent, keeping process message receipt available before breakdown. */
import { currentOfflineModeState, OFFLINE_MODE_ENV } from "@orvlet/shared/offline-guard";
import { TRAIN_WORKER_DIR_ENV } from "@orvlet/shared/document-parser-models";
import { APPLE_DATA_HELPER_PATH_ENV, IMAGE_HELPER_PATH_ENV, CODE_MAP_TREE_SITTER_WASM_DIR_ENV, NATIVE_COSINE_HELPER_PATH_ENV, NATURAL_LANGUAGE_HELPER_PATH_ENV, PDF_TEXT_HELPER_PATH_ENV } from "@orvlet/shared";
import { AUDIT_SIGNING_HELPER_PATH_ENV } from "@orvlet/shared/audit-log";
import { ORVLET_APPLICATION_RUN_ID_ENV } from "@orvlet/shared/application-run";
import { appleDataHelperCandidatePath } from "./appleData/appleDataMain.js";
import { bindDatabaseStartupRelay } from "./databaseStartupRelay.js";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import {
  app,
  BrowserWindow,
  MessageChannelMain,
  safeStorage,
  utilityProcess as electronUtilityProcess,
} from "electron";
import type { MessagePortMain, UtilityProcess as ElectronUtilityProcess } from "electron";
import {
  type ComputerUseExecuteResult,
  type HostAgentProcessErrorResponse,
  type HostAgentProcessExceptionResponse,
  type HostAgentProcessExitedResponse,
  type HostAgentProcessReadyResponse,
  type HostAgentProcessSpawnedResponse,
  type TaskRealtimeHostDeliveryKind,
  formatOrvletHostProcessName,
  HostMessageTypes,
  HostResponseTypes,
  hostResponseMessageSchema,
  InternalChannels,
  LAUNCH_MARKS_QUERY_KEY,
  RUNTIME_ORVLET_DEBUG,
  serializeLaunchMarks,
  type WorkspacePurpose,
  ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV,
} from "@orvlet/shared";
import { getMainLaunchPartialMarks } from "./desktopLaunchMarks.js";
import { BroadcastHub } from "./broadcastHub.js";
import type { TaskRealtimeBus } from "./taskRealtimeBus.js";
import type { LocalRuntimeOwners } from "./localRuntimeOwners.js";
import { createHostLogRelay } from "./hostLogRelay.js";
import {
  registerHostAgentProcess,
  registerHostProcess,
  unregisterHostAgentProcess,
  unregisterHostProcess,
} from "./resourceManagerWindow.js";
import { resolveHostResourceUsageResult } from "./resourceManagerHostSampling.js";
import {
  buildHostProcessEnv,
  hostModulePath,
  resolveBundledAgentBinaryPath,
} from "./desktopRuntimeEnv.js";
import { buildHostE2ECoverageEnv } from "./e2eCoverage.js";
import { createDesktopSecureEnclave } from "./desktopSecureEnclave.js";
import { deviceOwnerAuthHelperPath } from "./desktopMacHelperPath.js";
import { createDesktopCredentialEncryption } from "./desktopCredentialEncryption.js";
import { getBrowserTaskProfiles } from "./browserTaskProfiles.js";
import { getSupervisedTabRecovery } from "./browserView/supervisedTabRecovery.js";
import { getBrowserTemporarySessions } from "./browserTemporarySessions.js";
import { getBrowserRecordingReleaser } from "./browserView/browserGuestManagerRegistry.js";
import type { ComputerUseExecuteRequest } from "./computerUse/computerUseController.js";
import type { HostRunningTaskCounts } from "./appQuitGuard.js";
import type {
  AutomationLinearIssuesResult,
  AutomationWebhookSecretResult,
  BrowserAttentionLease,
  BrowserAttentionSupervisionState,
} from "@orvlet/shared";
import type { HostTrainingAgentRequest, HostTrainingAgentResult } from "@orvlet/shared/training-agent";
import type { HostHtmlPreviewRequest, HostHtmlPreviewResult } from "@orvlet/shared/visual-replies";
import type { HostOrvletEngineRequest, HostOrvletEngineResult, OrvletEnginePower } from "@orvlet/shared/orvlet-engine";

const credentialEncryption = createDesktopCredentialEncryption({
  whenReady: () => app.whenReady(), safeStorage,
  ...(process.platform === "darwin" ? { hardware: createDesktopSecureEnclave(deviceOwnerAuthHelperPath) } : {}),
});

export interface WindowBootstrapOptions {
  restoreSession?: boolean;
  supportsSettings?: boolean;
  initialWorkspacePath?: string;
  initialWorkspacePurpose?: WorkspacePurpose;
  unavailableWorkspacePath?: string;
  locale?: string;
  /** Task window (specs/desktop-windows.md): the task opened with `initialWorkspacePath`. */
  initialTaskId?: string;
  /** Renderer page role: absent for a main window. */
  windowRole?: "task" | "quickEntry";
  /** Task window view (specs/design-canvas.md): the design canvas opens with the task. */
  initialView?: "design";
  /** A New Window's key (specs/desktop-windows.md, "Restore New Windows"); keys its layout. */
  mainWindowKey?: string;
}

export interface HostInitMessage {
  type: typeof HostMessageTypes.InitLocal;
  hostId?: string;
  localRuntimeOwnership?: true;
  databaseStartupId?: string;
  deliveryKind?: TaskRealtimeHostDeliveryKind;
  feedbackApiBase?: string;
  workspacePath?: string;
  workspaceIdentity?: string;
  agentWarmupTargets?: Array<{
    workspacePath: string;
    workspaceIdentity?: string;
  }>;
  agentSpawnFallbackCwd?: string;
  /** Main parses Orvlet's built-in provider config path; Host/Services are unaware of the Electron install layout. */
  orvletBuiltinProviderConfigFilePath: string;
  /** Current native power observation, if any; services receive it before init-local admission. */
  orvletEnginePowerPolicy?: OrvletEnginePower | null;
  /** Main pre-collects and filters the machine's runtime environment; only permitted for InitLocal. */
  runtimeProcessEnvPatch?: Record<string, string>;
}

interface SpawnHostProcessOptions {
  internalChannel?: typeof InternalChannels.ServicePort | typeof InternalChannels.ScopedServicePort;
  internalPayload?: unknown;
  registerBroadcast?: boolean;
  taskRealtime?: {
    workspaceKeys: Iterable<string>;
    deliveryKind?: TaskRealtimeHostDeliveryKind;
    onHostId?: (hostId: string) => void;
  };
  onPortReady?: (port: MessagePortMain) => void;
  /** Shared SSH/WSL hosts do not get a special first-workspace RPC port. */
  attachInitialServicePort?: boolean;
}

/** One per launch of Main; every Local Host of this run gets the same value (row 3134). */
const APPLICATION_RUN_ID = randomUUID();
const exitedHostProcesses = new WeakSet<ElectronUtilityProcess>();
const disposingHostProcesses = new Set<ElectronUtilityProcess>();

/** The PDF text helper for knowledge collections; computed without I/O, like the Apple data helper. */
export function pdfTextHelperCandidatePath(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "pdf-text", "orvlet-pdf-text")
    : join(app.getAppPath(), "resources", "pdf-text", "orvlet-pdf-text");
}

/** The native image helper (specs/native-image-helper-row2835.md); computed without I/O. */
export function imageHelperCandidatePath(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "image", "orvlet-image")
    : join(app.getAppPath(), "resources", "image", "orvlet-image");
}

/** The cosine top-k helper (specs/native-cosine-topk-row2836.md); computed without I/O. */
export function cosineTopKHelperCandidatePath(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "cosine-topk", "orvlet-cosine-topk")
    : join(app.getAppPath(), "resources", "cosine-topk", "orvlet-cosine-topk");
}

/** The NaturalLanguage fallback helper (specs/natural-language-fallback.md); computed without I/O. */
export function naturalLanguageHelperCandidatePath(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "natural-language", "orvlet-natural-language")
    : join(app.getAppPath(), "resources", "natural-language", "orvlet-natural-language");
}

/** The Secure Enclave audit signer (specs/audit-log-secure-enclave-v153.md); computed without I/O. */
export function auditSigningHelperCandidatePath(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "audit-signing", "orvlet-audit-signing")
    : join(app.getAppPath(), "resources", "audit-signing", "orvlet-audit-signing");
}

/**
 * The code map's Tree-sitter WebAssembly files (specs/code-map.md, "Packaging"): copied next to the
 * packaged app; from source the Host resolves them from node_modules.
 */
/** The bundled Python worker scripts (train-worker): the document parser tool lives there (row 2634). */
function trainWorkerDir(): string {
  return app.isPackaged ? join(process.resourcesPath, "train-worker") : join(app.getAppPath(), "native", "train-worker");
}

function treeSitterWasmCandidateDir(): string | null {
  return app.isPackaged ? join(process.resourcesPath, "tree-sitter") : null;
}

export function listDisposingHostProcesses(): ElectronUtilityProcess[] {
  return Array.from(disposingHostProcesses);
}

export function loadWindow(
  win: BrowserWindow,
  page: "index" | "login" = "index",
  bootstrap?: WindowBootstrapOptions,
): Promise<void> {
  const query = Object.fromEntries(
    Object.entries({
      restoreSession:
        bootstrap?.restoreSession == null ? undefined : String(bootstrap.restoreSession),
      supportsSettings:
        bootstrap?.supportsSettings == null ? undefined : String(bootstrap.supportsSettings),
      initialWorkspacePath: bootstrap?.initialWorkspacePath,
      initialWorkspacePurpose: bootstrap?.initialWorkspacePurpose,
      unavailableWorkspacePath: bootstrap?.unavailableWorkspacePath,
      locale: bootstrap?.locale,
      initialTaskId: bootstrap?.initialTaskId,
      windowRole: bootstrap?.windowRole,
      initialView: bootstrap?.initialView,
      mainWindowKey: bootstrap?.mainWindowKey,
    }).filter((entry): entry is [string, string] => entry[1] != null),
  );

  if (page === "index") {
    const partial = getMainLaunchPartialMarks();
    query[LAUNCH_MARKS_QUERY_KEY] = serializeLaunchMarks({
      ...partial,
      loadUrl: Date.now(), // T3
    });
  }

  // Production builds cannot trust a development server address inherited from the environment, otherwise they get stuck on a blank page because of the local dev session.
  if (!app.isPackaged && process.env["ELECTRON_RENDERER_URL"]) {
    const base = process.env["ELECTRON_RENDERER_URL"];
    const url = new URL(page === "login" ? `${base}/login.html` : base);
    for (const [key, value] of Object.entries(query)) {
      url.searchParams.set(key, value);
    }
    return win.loadURL(url.toString());
  } else {
    return win.loadFile(join(import.meta.dirname, `../renderer/${page}.html`), {
      query,
    });
  }
}

export function spawnHostProcess(
  win: BrowserWindow,
  label: string,
  initMessage: HostInitMessage,
  dependencies: {
    /** Main The process has been completed by the Service End Grid Decision; Host Consume this quick picture only, not asking yourself or barrel. */
    desktopContextPromptEnabled?: () => boolean;
    logger: {
      info: (...args: unknown[]) => void;
      warn: (...args: unknown[]) => void;
    };
    broadcastHub: BroadcastHub;
    taskRealtimeBus?: TaskRealtimeBus;
    /** One agent runtime per local project across main windows (specs/desktop-windows.md). */
    localRuntimeOwners?: LocalRuntimeOwners;
    windowHostProcessMap: Map<number, ElectronUtilityProcess>;
    /** Running agent sessions per Host, read by the quit guard (appQuitGuard.ts). */
    hostRunningTaskCounts: HostRunningTaskCounts<ElectronUtilityProcess>;
    /** Local tasks with a running turn per Host, read for scheduled bot research (specs/dots.md). */
    hostLocalTurnCounts?: HostRunningTaskCounts<ElectronUtilityProcess>;
    onWorkspaceRunningTaskCountChanged?: (
      child: ElectronUtilityProcess,
      event: {
        workspacePath: string;
        workspaceIdentity?: string;
        runningTaskCount: number;
      },
    ) => void;
    onAgentProcessExited?: (event: HostAgentProcessExitedResponse) => void;
    onAgentProcessError?: (event: HostAgentProcessErrorResponse) => void;
    onAgentProcessException?: (event: HostAgentProcessExceptionResponse) => void;
    onAgentProcessReady?: (event: HostAgentProcessReadyResponse) => void;
    onAgentProcessSpawned?: (event: HostAgentProcessSpawnedResponse) => void;
    /** host → main: Deliver the results, transfer to cron scheduler The calculation of the conditioning machine. */
    onAutomationWebhookSecretResult?: (host: ElectronUtilityProcess, result: AutomationWebhookSecretResult) => void;
    /** host → main: a Linear label trigger's issue page for the cron scheduler (specs/linear-issue-tasks.md). */
    onAutomationLinearIssuesResult?: (host: ElectronUtilityProcess, result: AutomationLinearIssuesResult) => void;
    onCronRunResult?: (result: {
      runId: string;
      ok: boolean;
      taskId?: string;
      sessionId?: string;
      error?: string;
      failureKind?: "transient" | "permanent" | "missed" | "deferred" | "uncertain";
      /** deferred: when to try again (specs/dots.md). */
      retryAt?: number;
    }) => void;
    /** host → main: a scheduled run started or settled (specs/scheduled-tasks.md "Keeping the Mac awake"). */
    onCronRunActivity?: (activity: { runId: string; active: boolean; hostKey: string }) => void;
    /** The Host exited: its scheduled runs no longer keep the Mac awake. */
    onCronRunHostExited?: (hostKey: string) => void;
    /** host medium manual run Requests after discharge main immediately wake up scheduler. */
    onCronSchedulerWakeRequested?: (automationId: string) => void;
    /** A Host reported that automations exist (specs/scheduled-tasks.md, "When the scheduler process starts"). */
    onAutomationsPresent?: () => void;
    // browser-use: main using WebContentsView+CDP Implementing an order. realization by the host injected; the absence of the province backend_unavailable.
    handleBrowserExecuteRequest?: (params: {
      win: BrowserWindow;
      requestId: string;
      browserId?: string;
      browserGeneration?: number;
      browserTaskScope?: { tabIds: string[]; activeTabId?: string };
      sessionId: string;
      turnId?: string;
      workspaceKey?: string;
      workspacePath?: string;
      workspaceIdentity?: string;
      remoteSessionId?: string;
      clientMode?: "desktop-continuous" | "web-remote-replayable";
      sessionContext?: "live" | "cached";
      command: unknown;
      /** A held account step the user allowed (specs/browser-account-actions-v153-row-1374.md). */
      accountActionApproval?: { challengeId: string };
      /** The validated attention lease of a supervised session (specs/browser-use.md, row 1531). */
      attentionLease?: BrowserAttentionLease;
    }) => Promise<{ ok: boolean; [k: string]: unknown }>;
    /**
     * host → main: supervised-session state (specs/browser-use.md, "Attention supervision
     * (row 1531)"); Main answers its pending control and pushes it to the window's renderer.
     */
    handleBrowserAttentionState?: (
      win: BrowserWindow,
      response: {
        requestId?: string;
        ok?: boolean;
        refusal?: string;
        state: BrowserAttentionSupervisionState;
      },
    ) => void;
    /** Host After completion of the license, by Main The local video realpath Join the accurate agreement authorized collection. */
    authorizeLocalMediaPreviewPath?: (path: string) => Promise<string>;
    registerArtifactFileMount?: (source: ArtifactFileMountSources, current: () => boolean) => string;
    /** Computer Use: runs one command through the native helper (specs/computer-use.md). */
    handleComputerUseExecuteRequest?: (params: ComputerUseExecuteRequest) => Promise<ComputerUseExecuteResult>;
    /** Orvlet Engine (specs/orvlet-engine.md): Main's answer to a Host's private engine request. */
    /** Model Studio (row 2814): Main plans and starts agent-requested training jobs from signed plans. */
    handleTrainingAgentRequest?: (request: HostTrainingAgentRequest) => Promise<Omit<HostTrainingAgentResult, "type" | "requestId">>;
    handleHtmlPreviewRequest?: (request: HostHtmlPreviewRequest) => Promise<Omit<HostHtmlPreviewResult, "type" | "requestId">>;
    handleOrvletEngineRequest?: (
      request: HostOrvletEngineRequest,
    ) => Promise<Omit<HostOrvletEngineResult, "type" | "requestId">>;
  },
  options?: SpawnHostProcessOptions,
): ElectronUtilityProcess {
  const hostId = randomUUID();
  const agentBinaryPath = resolveBundledAgentBinaryPath();
  const appleDataHelperPath = appleDataHelperCandidatePath();
  const pdfTextHelperPath = pdfTextHelperCandidatePath();
  const imageHelperPath = imageHelperCandidatePath();
  const cosineTopKHelperPath = cosineTopKHelperCandidatePath();
  const naturalLanguageHelperPath = naturalLanguageHelperCandidatePath();
  const auditSigningHelperPath = auditSigningHelperCandidatePath();
  const treeSitterWasmDir = treeSitterWasmCandidateDir();
  const execArgv = [
    ...(RUNTIME_ORVLET_DEBUG ? [`--inspect-brk=${RUNTIME_ORVLET_DEBUG}`] : []),
    "--no-warnings",
  ];
  const child = electronUtilityProcess.fork(hostModulePath, [], {
    serviceName: formatOrvletHostProcessName(label),
    execArgv,
    env: {
      ...buildHostProcessEnv(),
      ...buildHostE2ECoverageEnv(),
      ORVLET_PROCESS_LABEL: label,
      // Reconnect versus application restart (specs/session-auto-reconnect.md, row 3134).
      [ORVLET_APPLICATION_RUN_ID_ENV]: APPLICATION_RUN_ID,
      // Work offline (specs/offline-mode.md): the Host starts in Main's state until it reads the file.
      [OFFLINE_MODE_ENV]: currentOfflineModeState()?.isOffline() === true ? "1" : "0",
      // Apple data connectors (specs/apple-connectors.md): the Host checks the helper before use.
      ...(appleDataHelperPath ? { [APPLE_DATA_HELPER_PATH_ENV]: appleDataHelperPath } : {}),
      // Knowledge collections (specs/knowledge-collections.md): the Host checks the helper before use.
      ...(pdfTextHelperPath ? { [PDF_TEXT_HELPER_PATH_ENV]: pdfTextHelperPath } : {}),
      // Image resize/compress/background removal (specs/native-image-helper-row2835.md); jimp is the fallback.
      ...(imageHelperPath ? { [IMAGE_HELPER_PATH_ENV]: imageHelperPath } : {}),
      // Vector scoring (specs/native-cosine-topk-row2836.md): the Host falls back to JavaScript when it cannot start.
      ...(cosineTopKHelperPath ? { [NATIVE_COSINE_HELPER_PATH_ENV]: cosineTopKHelperPath } : {}),
      // Offline NaturalLanguage fallback (specs/natural-language-fallback.md).
      ...(naturalLanguageHelperPath ? { [NATURAL_LANGUAGE_HELPER_PATH_ENV]: naturalLanguageHelperPath } : {}),
      // Audit log (specs/audit-log-secure-enclave-v153.md): the Host signs with the Secure Enclave.
      ...(auditSigningHelperPath ? { [AUDIT_SIGNING_HELPER_PATH_ENV]: auditSigningHelperPath } : {}),
      // Code map (specs/code-map.md): the Host loads its grammars from this folder when packaged.
      ...(treeSitterWasmDir ? { [CODE_MAP_TREE_SITTER_WASM_DIR_ENV]: treeSitterWasmDir } : {}),
      [TRAIN_WORKER_DIR_ENV]: trainWorkerDir(),
      ...(dependencies.desktopContextPromptEnabled
        ? {
            [ORVLET_DESKTOP_CONTEXT_PROMPT_ENABLED_ENV]: dependencies.desktopContextPromptEnabled()
              ? "1"
              : "0",
          }
        : {}),
    },
  });

  dependencies.logger.info(
    `[spawnHostProcess] forked host process for (${label}), pid=${child.pid}`,
  );
  dependencies.logger.info(`[spawnHostProcess] host module path: ${hostModulePath}`);
  dependencies.logger.info(
    `[spawnHostProcess] agent binary path: ${agentBinaryPath ?? "<not found>"}`,
  );

  // Distance connection with local service sharing window Host, level of process stdout No identity request.
  // Connecting progress is changed HostResponseTypes.RemoteWorkspaceConnectionLog by requestId to report.
  const hostLogRelay = createHostLogRelay(
    label,
    dependencies.logger as Parameters<typeof createHostLogRelay>[1],
  );

  child.stderr?.on("data", (data: Buffer) => {
    hostLogRelay.onStderr(data.toString());
  });
  child.stdout?.on("data", (data: Buffer) => {
    hostLogRelay.onStdout(data.toString());
  });

  const databaseStartupRelay = bindDatabaseStartupRelay(win, child, hostId);
  child.on("message", (message: unknown) => {
    const result = hostResponseMessageSchema.safeParse(message);
    if (!result.success) {
      return;
    }

    if (result.data.type === HostResponseTypes.CredentialCipherRequest) {
      const request = result.data;
      void credentialEncryption[request.operation](request.value).then(
        (value) => {
          if (!exitedHostProcesses.has(child) && !disposingHostProcesses.has(child)) {
            child.postMessage({ type: HostMessageTypes.CredentialCipherResult, requestId: request.requestId, ok: true, value });
          }
        },
        () => {
          if (!exitedHostProcesses.has(child) && !disposingHostProcesses.has(child)) {
            child.postMessage({ type: HostMessageTypes.CredentialCipherResult, requestId: request.requestId, ok: false });
          }
        },
      ).catch(() => { /* The requesting Host exited before its private reply. */ });
      return;
    }

    if (result.data.type === HostResponseTypes.TrainingAgentRequest) {
      const request = result.data;
      const reply = (value: Omit<HostTrainingAgentResult, "type" | "requestId">): void => {
        if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) return;
        child.postMessage({ type: HostMessageTypes.TrainingAgentResult, requestId: request.requestId, ...value });
      };
      const handler = dependencies.handleTrainingAgentRequest;
      if (!handler) {
        reply({ ok: false, error: "Training is not available in this window." });
        return;
      }
      void handler(request)
        .then(reply, (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        .catch(() => { /* The requesting Host exited before its private reply. */ });
      return;
    }

    if (result.data.type === HostResponseTypes.HtmlPreviewRequest) {
      const request = result.data;
      const reply = (value: Omit<HostHtmlPreviewResult, "type" | "requestId">): void => {
        if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) return;
        child.postMessage({ type: HostMessageTypes.HtmlPreviewResult, requestId: request.requestId, ...value });
      };
      const handler = dependencies.handleHtmlPreviewRequest;
      if (!handler) {
        reply({ ok: false, error: "HTML preview is not available in this window." });
        return;
      }
      void handler(request)
        .then(reply, (error: unknown) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }))
        .catch(() => { /* The requesting Host exited before its private reply. */ });
      return;
    }

    if (result.data.type === HostResponseTypes.OrvletEngineRequest) {
      const request = result.data;
      const handler = dependencies.handleOrvletEngineRequest;
      const reply = (value: Omit<HostOrvletEngineResult, "type" | "requestId">): void => {
        if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) return;
        child.postMessage({ type: HostMessageTypes.OrvletEngineResult, requestId: request.requestId, ...value });
      };
      if (!handler) {
        reply({ ok: false, error: "The Orvlet Engine is not available in this window." });
        return;
      }
      void handler(request)
        .then(reply, (error: unknown) =>
          reply({ ok: false, error: error instanceof Error ? error.message : String(error) }),
        )
        .catch(() => { /* The requesting Host exited before its private reply. */ });
      return;
    }

    if (result.data.type === HostResponseTypes.DatabaseStartupState) {
      databaseStartupRelay.receive(result.data.state);
      return;
    }

    if (result.data.type === HostResponseTypes.Log) {
      hostLogRelay.onStructuredLog(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.ResourceUsageSnapshotResult) {
      resolveHostResourceUsageResult(label, result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.ArtifactFileRegisterRequest) {
      const request = result.data;
      const current = () => !win.isDestroyed() && !win.webContents.isDestroyed()
        && !exitedHostProcesses.has(child) && !disposingHostProcesses.has(child)
        && dependencies.windowHostProcessMap.get(win.webContents.id) === child;
      if (!current()) return;
      try {
        const ticket = dependencies.registerArtifactFileMount?.(request.source, current);
        child.postMessage({ type: HostMessageTypes.ArtifactFileRegisterResult, requestId: request.requestId,
          ...(ticket ? { ticket } : { error: "Artifact file mounting is unavailable" }) });
      } catch {
        if (current()) child.postMessage({ type: HostMessageTypes.ArtifactFileRegisterResult,
          requestId: request.requestId, error: "Artifact file mounting was refused" });
      }
      return;
    }

    if (result.data.type === HostResponseTypes.LocalMediaPreviewPathAuthorizeRequest) {
      const request = result.data;
      const authorize = dependencies.authorizeLocalMediaPreviewPath;
      if (!authorize) {
        child.postMessage({
          type: HostMessageTypes.LocalMediaPreviewPathAuthorizeResult,
          requestId: request.requestId,
          ok: false,
          error: "Local media preview path authorization is unavailable.",
        });
        return;
      }
      void authorize(request.path)
        .then((path) => {
          child.postMessage({
            type: HostMessageTypes.LocalMediaPreviewPathAuthorizeResult,
            requestId: request.requestId,
            ok: true,
            path,
          });
        })
        .catch((error) => {
          child.postMessage({
            type: HostMessageTypes.LocalMediaPreviewPathAuthorizeResult,
            requestId: request.requestId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }

    if (result.data.type === HostResponseTypes.BrowserTaskProfilesRelease) {
      // The Local Host archived or deleted tasks: clear their per-task browser profiles and end
      // their temporary signed-out sessions (specs/browser-use.md).
      const profiles = getBrowserTaskProfiles();
      if (profiles) {
        void profiles.release(result.data.taskIds).catch((error: unknown) => {
          dependencies.logger.warn("[browser-profiles] releasing task browser profiles failed", error);
        });
      }
      // Their supervised tabs' restart recovery records go too (specs/browser-use.md,
      // "Attention supervision (row 1531)").
      void getSupervisedTabRecovery()?.forgetTasks(result.data.taskIds);
      const temporarySessions = getBrowserTemporarySessions();
      if (temporarySessions) {
        void temporarySessions.endForTasks(result.data.taskIds).catch((error: unknown) => {
          dependencies.logger.warn(
            "[browser-temporary] ending temporary task sessions failed",
            error,
          );
        });
      }
      // Their browser recordings go with them (row 3212, specs/task-history-deletion.md).
      getBrowserRecordingReleaser()?.forgetTaskRecordings(result.data.taskIds);
      return;
    }

    if (result.data.type === HostResponseTypes.BrowserExecuteRequest) {
      // browser-use: main using WebContentsView+CDP Execution of Order ( handleBrowserExecuteRequest).
      // Returns when the absence is achieved backend_unavailable, The channel is open but not blocked.
      const requestId = result.data.requestId;
      const handler = dependencies.handleBrowserExecuteRequest;
      const fallback = {
        ok: false as const,
        error: {
          code: "backend_unavailable",
          message: "browser executor not ready",
        },
        elapsedMs: 0,
      };
      void (
        handler
          ? handler({
              win,
              requestId,
              browserId: result.data.browserId,
              browserGeneration: result.data.browserGeneration,
              browserTaskScope: result.data.browserTaskScope,
              sessionId: result.data.sessionId,
              turnId: result.data.turnId,
              workspaceKey: result.data.workspaceKey,
              workspacePath: result.data.workspacePath,
              workspaceIdentity: result.data.workspaceIdentity,
              remoteSessionId: result.data.remoteSessionId,
              clientMode: result.data.clientMode,
              sessionContext: result.data.sessionContext,
              command: result.data.command,
              ...(result.data.accountActionApproval
                ? { accountActionApproval: result.data.accountActionApproval }
                : {}),
              ...(result.data.attentionLease ? { attentionLease: result.data.attentionLease } : {}),
            }).catch((error: unknown) => ({
              ok: false as const,
              error: {
                code: "execution_error",
                message: error instanceof Error ? error.message : String(error),
              },
              elapsedMs: 0,
            }))
          : Promise.resolve(fallback)
      ).then((commandResult) => {
        child.postMessage({
          type: HostMessageTypes.BrowserExecuteResult,
          requestId,
          result: commandResult,
        });
      });
      return;
    }

    if (result.data.type === HostResponseTypes.BrowserAttentionState) {
      // Supervised browser sessions (row 1531): the owner's state for this window's renderer.
      const { type: _type, windowId: _windowId, ...response } = result.data;
      dependencies.handleBrowserAttentionState?.(win, response);
      return;
    }

    if (result.data.type === HostResponseTypes.ComputerUseExecuteRequest) {
      const request = result.data;
      const handler = dependencies.handleComputerUseExecuteRequest;
      const reply = (commandResult: ComputerUseExecuteResult): void => {
        if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) return;
        child.postMessage({
          type: HostMessageTypes.ComputerUseExecuteResult,
          requestId: request.requestId,
          result: commandResult,
        });
      };
      if (!handler) {
        reply({ ok: false, error: { code: "not_supported", message: "Computer Use is not available in this window." } });
        return;
      }
      void handler({
        hostKey: hostId,
        ownerWindowId: win.id,
        requestId: request.requestId,
        sessionId: request.sessionId,
        ...(request.turnId ? { turnId: request.turnId } : {}),
        ...(request.workspaceKey ? { workspaceKey: request.workspaceKey } : {}),
        ...(request.readOnlyApps ? { readOnlyApps: request.readOnlyApps } : {}),
        ...(request.deniedApps ? { deniedApps: request.deniedApps } : {}),
        command: request.command,
        interrupt: () => {
          if (exitedHostProcesses.has(child) || disposingHostProcesses.has(child)) return;
          child.postMessage({
            type: HostMessageTypes.ComputerUseStop,
            sessionId: request.sessionId,
            ...(request.turnId ? { turnId: request.turnId } : {}),
          });
        },
      })
        .catch((error: unknown) => ({
          ok: false as const,
          error: { code: "internal", message: error instanceof Error ? error.message : String(error) },
        }))
        .then(reply);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessSpawned) {
      registerHostAgentProcess(label, {
        pid: result.data.pid,
        provider: result.data.provider,
        workspacePath: result.data.workspacePath,
        command: result.data.command,
        args: result.data.args,
        startedAt: result.data.startedAt,
      });
      dependencies.localRuntimeOwners?.agentSpawned(child, result.data.pid);
      dependencies.onAgentProcessSpawned?.(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessReady) {
      dependencies.onAgentProcessReady?.(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessExited) {
      unregisterHostAgentProcess(label, result.data.pid);
      dependencies.localRuntimeOwners?.agentExited(child, result.data.pid);
      dependencies.onAgentProcessExited?.(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessError) {
      dependencies.onAgentProcessError?.(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.AgentProcessException) {
      dependencies.onAgentProcessException?.(result.data);
      return;
    }

    if (result.data.type === HostResponseTypes.AutomationWebhookSecretResult) {
      dependencies.onAutomationWebhookSecretResult?.(child, result.data);
      return;
    }
    if (result.data.type === HostResponseTypes.AutomationLinearIssuesResult) {
      dependencies.onAutomationLinearIssuesResult?.(child, result.data);
      return;
    }
    if (result.data.type === HostResponseTypes.CronRunResult) {
      dependencies.onCronRunResult?.({
        runId: result.data.runId,
        ok: result.data.ok,
        taskId: result.data.taskId,
        sessionId: result.data.sessionId,
        error: result.data.error,
        failureKind: result.data.failureKind,
        ...(result.data.retryAt !== undefined ? { retryAt: result.data.retryAt } : {}),
      });
      return;
    }

    if (result.data.type === HostResponseTypes.CronRunActivity) {
      dependencies.onCronRunActivity?.({ runId: result.data.runId, active: result.data.active, hostKey: label });
      return;
    }

    if (result.data.type === HostResponseTypes.CronSchedulerWakeRequest) {
      dependencies.onCronSchedulerWakeRequested?.(result.data.automationId);
      return;
    }

    if (result.data.type === HostResponseTypes.AutomationsPresent) {
      dependencies.onAutomationsPresent?.();
      return;
    }

    if (result.data.type === HostResponseTypes.AgentRunningTaskCountChanged) {
      dependencies.hostRunningTaskCounts.report(
        child,
        result.data.runningTaskCount,
        result.data.runningTaskTitles ?? [],
      );
      if (result.data.localTurnCount !== undefined) dependencies.hostLocalTurnCounts?.report(child, result.data.localTurnCount);
      dependencies.logger.info(
        `[app-quit] host running agent sessions updated (${label}) count=${result.data.runningTaskCount}`,
      );
      return;
    }

    if (result.data.type === HostResponseTypes.WorkspaceRunningTaskCountChanged) {
      dependencies.onWorkspaceRunningTaskCountChanged?.(child, {
        workspacePath: result.data.workspacePath,
        workspaceIdentity: result.data.workspaceIdentity,
        runningTaskCount: result.data.runningTaskCount,
      });
      return;
    }
  });

  const shouldAttachRealtimeHost = options?.taskRealtime != null;
  const hostInitMessage: HostInitMessage = shouldAttachRealtimeHost
    ? {
        ...initMessage,
        databaseStartupId: databaseStartupRelay.startupId,
        hostId,
        ...(dependencies.localRuntimeOwners ? { localRuntimeOwnership: true } : {}),
        deliveryKind: options?.taskRealtime?.deliveryKind,
      }
    : { ...initMessage, databaseStartupId: databaseStartupRelay.startupId };

  if (options?.attachInitialServicePort === false) {
    child.postMessage(hostInitMessage);
  } else {
    const { port1, port2 } = new MessageChannelMain();
    child.postMessage(hostInitMessage, [port2]);

    if (options?.onPortReady) {
      options.onPortReady(port1);
    } else {
      win.webContents.postMessage(
        options?.internalChannel ?? InternalChannels.ServicePort,
        options?.internalChannel === InternalChannels.ScopedServicePort
          ? (options.internalPayload ?? null)
          : { databaseStartupId: databaseStartupRelay.startupId },
        [port1],
      );
    }
  }

  const windowId = win.webContents.id;
  const shouldRegisterBroadcast = options?.registerBroadcast ?? true;
  if (shouldRegisterBroadcast) {
    dependencies.broadcastHub.register(windowId, child);
  }

  if (shouldAttachRealtimeHost && dependencies.taskRealtimeBus && options?.taskRealtime) {
    dependencies.taskRealtimeBus.registerHost({
      hostId,
      windowId: win.id,
      child,
      workspaceKeys: options.taskRealtime.workspaceKeys,
      deliveryKind: options.taskRealtime.deliveryKind,
    });
    options.taskRealtime.onHostId?.(hostId);
  }
  if (shouldAttachRealtimeHost && dependencies.localRuntimeOwners) {
    dependencies.localRuntimeOwners.registerHost(hostId, child);
  }

  registerHostProcess(label, child);

  child.on("exit", (code) => {
    exitedHostProcesses.add(child);
    hostLogRelay.flushRawLogs();
    dependencies.logger.info(`[spawnHostProcess] host process (${label}) exited with code ${code}`);
    dependencies.hostRunningTaskCounts.forget(child);
    dependencies.hostLocalTurnCounts?.forget(child);
    const currentForWindow = dependencies.windowHostProcessMap.get(windowId);
    const isCurrentWindowHost = currentForWindow === undefined || currentForWindow === child;
    if (isCurrentWindowHost) {
      dependencies.onCronRunHostExited?.(label);
      if (shouldRegisterBroadcast) {
        dependencies.broadcastHub.unregister(windowId);
      }
      unregisterHostProcess(label);
    }
    for (const [wcId, process] of dependencies.windowHostProcessMap) {
      if (process === child) {
        dependencies.windowHostProcessMap.delete(wcId);
        break;
      }
    }
  });

  return child;
}

export function disposeHostProcess(
  child: ElectronUtilityProcess,
  label: string,
  disposingHostProcessTimers: WeakMap<ElectronUtilityProcess, ReturnType<typeof setTimeout>>,
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  },
  forceKillDelayMs = 300,
) {
  if (disposingHostProcessTimers.has(child)) {
    return;
  }
  disposingHostProcesses.add(child);

  logger.info(
    `[disposeHostProcess] disposing host process (${label}), pid=${child.pid ?? "unknown"}`,
  );

  try {
    child.postMessage({ type: HostMessageTypes.Dispose });
  } catch (error) {
    logger.warn(`[disposeHostProcess] failed to post dispose to (${label}):`, error);
  }

  // host received Dispose Then I need to wait agent The Process Tree SIGTERM/SIGKILL The bottom is finished.
  // if main still under 150/300ms Strong killing host, host I will leave first, orvlet-cli/app-server The child’s process may be init Become an orphan.
  const effectiveForceKillDelayMs = Math.max(forceKillDelayMs, 3_500);
  const killTimer = setTimeout(() => {
    disposingHostProcessTimers.delete(child);
    try {
      child.kill();
    } catch (error) {
      logger.warn(`[disposeHostProcess] failed to kill host process (${label}):`, error);
    }
  }, effectiveForceKillDelayMs);

  disposingHostProcessTimers.set(child, killTimer);
  child.once("exit", () => {
    exitedHostProcesses.add(child);
    disposingHostProcesses.delete(child);
    clearTimeout(killTimer);
    disposingHostProcessTimers.delete(child);
  });
}
export function disposeHostProcessAndWait(
  child: ElectronUtilityProcess,
  label: string,
  disposingHostProcessTimers: WeakMap<ElectronUtilityProcess, ReturnType<typeof setTimeout>>,
  logger: {
    info: (...args: unknown[]) => void;
    warn: (...args: unknown[]) => void;
  },
  options: {
    forceKillDelayMs?: number;
    waitTimeoutMs?: number;
  } = {},
): Promise<void> {
  // Electron UtilityProcess is not a Node ChildProcess and does not have an exitCode property.
  // Track exit state in exitedHostProcesses Set to avoid premature disposal.
  if (exitedHostProcesses.has(child)) {
    return Promise.resolve();
  }

  const waitTimeoutMs = Math.max(options.waitTimeoutMs ?? 0, 0);

  return new Promise((resolve) => {
    let settled = false;
    let waitTimeout: ReturnType<typeof setTimeout> | null = null;

    const settle = () => {
      if (settled) {
        return;
      }
      settled = true;
      if (waitTimeout) {
        clearTimeout(waitTimeout);
        waitTimeout = null;
      }
      resolve();
    };

    child.once("exit", () => {
      exitedHostProcesses.add(child);
      settle();
    });

    if (waitTimeoutMs > 0) {
      waitTimeout = setTimeout(() => {
        logger.warn(
          `[disposeHostProcessAndWait] host process exit wait timed out (${label}), pid=${child.pid ?? "unknown"}`,
        );
        settle();
      }, waitTimeoutMs);
      waitTimeout.unref?.();
    }

    disposeHostProcess(child, label, disposingHostProcessTimers, logger, options.forceKillDelayMs);
  });
}
