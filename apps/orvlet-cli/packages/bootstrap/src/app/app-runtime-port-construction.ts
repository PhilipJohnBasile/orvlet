import { join } from "node:path";
import { createNodeToolArtifactStore } from "@orvlet/adapters/storage";
import { resolvePath } from "@orvlet/adapters/config";
import { createNodeFileSystemAdapter } from "@orvlet/adapters/fs";
import { createNodeWebFetchHttpClientAdapter } from "@orvlet/adapters/http";
import { createImageProcessorAdapter } from "@orvlet/adapters/image";
import { createNativeVideoProcessor } from "@orvlet/adapters/video";
import { createPopplerPdfDocumentAdapter } from "@orvlet/adapters/pdf";
import { applyTaskPermissionProfile, createTaskExecutionPort } from "./task-execution-port.js";
import { createNodeSessionMailboxAdapter } from "@orvlet/adapters/mailbox";
import { createMcpAdapter } from "@orvlet/adapters/mcp";
import { PermissionService } from "@orvlet/core";
import { isMessageEnabled } from "./app-config-options.js";
import { projectIdFromDirectory } from "./paths.js";
import { asLocalSettingStore, readProjectPermissionMode } from "./session-store.js";
import {
  debugRuntimeConfigResolved,
  markMcpAdapterInitialized,
  markStorageAdaptersInitialized,
} from "./startup-marks.js";
import type { AppConstructionAccessors } from "./app-construction-accessors.js";

export function createAppRuntimePorts(ports: AppConstructionAccessors) {
  const options = ports.options();
  const sessionStore = ports.sessionStore();
  const storageRoot = ports.storageRoot();
  const cliStorageRoot = ports.cliStorageRoot();
  const startupTimer = ports.startupTimer();
  const runtimeConfig = ports.runtimeConfig();
  const appVersion = ports.appVersion();
  const logger = ports.logger();
  const configResult = ports.configResult();
  const workingDirectory = ports.workingDirectory();
  const configuredMcpServers = ports.configuredMcpServers();
  const artifactStore =
    options.artifactStore ??
    createNodeToolArtifactStore({
      // Artifact files are sealed while the session store is encrypted (specs/encrypted-storage.md).
      ...(hasArtifactSealing(sessionStore)
        ? { sealing: () => sessionStore.artifactSealingKey() }
        : {}),
      imageCacheRootDir: join(storageRoot, "cli", "image-cache"),
      pdfCacheRootDir: join(storageRoot, "cli", "pdf-cache"),
      rootDir: join(storageRoot, "cli", "artifacts"),
      videoCacheRootDir: join(storageRoot, "cli", "video-cache"),
    });
  const imageProcessorPort = options.imageProcessorPort ?? createImageProcessorAdapter({ env: options.env ?? process.env });
  const messageEnabled = isMessageEnabled(options.env ?? process.env);
  const sessionMailboxPort =
    options.sessionMailboxPort ??
    (messageEnabled
      ? createNodeSessionMailboxAdapter({
          rootDir: resolvePath(
            (options.env ?? process.env).ORVLET_MAILBOX_ROOT ?? "~/.orvlet/mailbox",
          ),
        })
      : undefined);
  markStorageAdaptersInitialized({
    cliStorageRoot,
    hasInjectedArtifactStore: options.artifactStore !== undefined,
    hasInjectedSessionStore: options.sessionStore !== undefined,
    startupTimer,
    storageRoot,
  });
  const mcpPort =
    options.mcpPort ??
    // An external agent does not use Orvlet's MCP servers: the runtime starts none while it carries
    // out the task, and starts them after a switch back to Orvlet (creating the adapter starts
    // nothing; specs/external-agents.md).
    (runtimeConfig.mcp?.enabled === false
      ? undefined
      : (options.mcpPortFactory?.({ workingDirectory }) ??
        createMcpAdapter({
          clientVersion: appVersion,
          env: options.env,
          logger,
          // Hashes of each server's tool definitions, kept across sessions (specs/mcp-tool-definition-changes.md).
          definitionLedgerPath: join(cliStorageRoot, "mcp-definition-ledger.json"),
          network: {
            httpProxy: configResult.config.network.httpProxy,
            noProxy: configResult.config.network.noProxy,
            caCertFile: configResult.config.network.caCertFile,
          },
          workingDirectory,
          // Shell environment policy key (specs/shell-environment-policy.md).
          ...(runtimeConfig.workspaceIdentity
            ? { workspaceIdentity: String(runtimeConfig.workspaceIdentity) }
            : {}),
        })));
  const ownsMcpPort = options.mcpPort === undefined && mcpPort !== undefined;
  // Scoped to the task's workspace (shell environment policy) and answering sandbox questions
  // with the task's permission profile (specs/permission-profiles.md).
  const executionPort = options.executionPort
    ? applyTaskPermissionProfile(options.executionPort, runtimeConfig)
    : createTaskExecutionPort(
        {
          network: {
            httpProxy: configResult.config.network.httpProxy,
            noProxy: configResult.config.network.noProxy,
            caCertFile: configResult.config.network.caCertFile,
          },
          outputRootDir: join(storageRoot, "cli", "exec"),
          processEnv: options.env ?? process.env,
        },
        { workingDirectory, runtimeConfig },
      );
  const ownsExecutionPort = options.executionPort === undefined;
  const videoHelper = (options.env ?? process.env).ORVLET_VIDEO_HELPER_PATH;
  const videoProcessorPort = options.videoProcessorPort ?? (videoHelper
    ? createNativeVideoProcessor({ executionPort, executablePath: videoHelper }) : undefined);
  const pdfDocumentPort =
    options.pdfDocumentPort ?? createPopplerPdfDocumentAdapter({ executionPort });
  // browser-use control port: only available for injection when acting as host (desktop); no local fallback (pure CLI has no browser underneath).
  const fileSystemPort = options.fileSystemPort ?? createNodeFileSystemAdapter();
  const httpClientPort =
    options.httpClientPort ??
    createNodeWebFetchHttpClientAdapter({
      env: options.env ?? process.env,
      timeoutMs: configResult.config.network.timeout,
      proxyUrl: configResult.config.network.httpProxy,
      noProxy: configResult.config.network.noProxy,
      caCertFile: configResult.config.network.caCertFile,
    });
  markMcpAdapterInitialized({
    configuredMcpServers,
    hasInjectedMcpPort: options.mcpPort !== undefined,
    mcpEnabled: runtimeConfig.mcp?.enabled !== false,
    startupTimer,
    trustedMcpServerCount: Object.keys(runtimeConfig.mcp?.servers ?? {}).length,
  });
  debugRuntimeConfigResolved({
    configResult,
    logger,
    runtimeConfig,
  });
  return { artifactStore, imageProcessorPort, sessionMailboxPort, mcpPort, ownsMcpPort, executionPort, ownsExecutionPort, pdfDocumentPort, videoProcessorPort, fileSystemPort, httpClientPort };
}

function hasArtifactSealing(
  store: unknown,
): store is { artifactSealingKey(): Promise<import("@orvlet/shared/storage-encryption").StorageKey | undefined> } {
  return typeof (store as { artifactSealingKey?: unknown } | null)?.artifactSealingKey === "function";
}


export function createAppPermissionService(ports: AppConstructionAccessors) {
  const options = ports.options();
  const configResult = ports.configResult();
  const restricted = options.restricted === true;
  const permissionService = new PermissionService({
    allowedTools: new Set(restricted ? [] : configResult.config.permission.allowedTools),
    autoApproveHighRisk: restricted ? false : configResult.config.permission.autoApproveHighRisk,
    disallowedTools: new Set(configResult.config.permission.disallowedTools),
    allowMediumRiskInAutoMode: restricted ? false : configResult.config.permission.allowMediumRiskInAuto,
    ...(restricted ? { ignoreSavedAllowRules: true } : {}),
  });
  return permissionService;
}

export function createAppSessionSettings(ports: AppConstructionAccessors) {
  const sessionStore = ports.sessionStore();
  const workingDirectory = ports.workingDirectory();
  const options = ports.options();
  const localSettingStore = asLocalSettingStore(sessionStore);
  const projectID = projectIdFromDirectory(workingDirectory);
  const persistedMode = options.runtimeConfig?.mode
    ? undefined
    : readProjectPermissionMode(localSettingStore, projectID);
  return { localSettingStore, projectID, persistedMode };
}
