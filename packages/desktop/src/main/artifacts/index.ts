import { ArtifactFileTickets } from "./artifactFileTickets.js";
import { join } from "node:path";
import type { CustomScheme } from "electron";
import { ARTIFACT_PARTITION } from "@orvlet/shared/artifacts";
import { registerArtifactIpcHandlers } from "./artifactIpc.js";
import { ArtifactMountStore } from "./artifactMountStore.js";
import { ARTIFACT_SCHEME_PRIVILEGE, applyArtifactWebviewAttachPolicy } from "./artifactSandboxPolicy.js";
import {
  installArtifactSession,
  isArtifactGuestWebContents,
  syncArtifactPartitionProxy,
} from "./artifactSession.js";
import {
  createVisualReplyPreviewService,
  type VisualReplyPreviewService,
} from "./visualReplyPreview.js";
import type { PluginSandboxInitialTheme } from "./mcpAppHostPage.js";

/**
 * Artifact and MCP App sandbox owned by Main (specs/artifacts.md, specs/mcp-apps.md): the
 * `orvlet-artifact:` scheme, its partition, the mounted copies, printing and thumbnails.
 */

const MCP_APP_BRIDGE_PRELOAD_PATH = join(import.meta.dirname, "../preload/artifactMcpAppBridge.cjs");
/** Live artifact bridge (specs/live-artifacts.md), attached only to `live-` hosts. */
const LIVE_ARTIFACT_BRIDGE_PRELOAD_PATH = join(import.meta.dirname, "../preload/artifactLiveBridge.cjs");

type SchemeRegistrar = {
  registerSchemesAsPrivileged(schemes: CustomScheme[]): void;
};

/**
 * Electron accepts one privileged-scheme registration; this wraps the existing registrar so the
 * artifact scheme joins the same call before `app.ready`.
 */
export function withArtifactSchemePrivilege(registrar: SchemeRegistrar): SchemeRegistrar {
  return {
    registerSchemesAsPrivileged(schemes) {
      registrar.registerSchemesAsPrivileged([
        ...schemes,
        { scheme: ARTIFACT_SCHEME_PRIVILEGE.scheme, privileges: { ...ARTIFACT_SCHEME_PRIVILEGE.privileges } },
      ]);
    },
  };
}

export interface InstalledArtifactSandbox {
  tickets: ArtifactFileTickets;
  visualReplyPreview: VisualReplyPreviewService;
}

export function installArtifactSandbox(options: {
  userDataPath: string;
  isAppUrl: (url: string) => boolean;
  logger: { info: (message: string) => void; warn: (message: string) => void };
  resolveInitialTheme?: () => PluginSandboxInitialTheme;
}): InstalledArtifactSandbox {
  const store = new ArtifactMountStore(join(options.userDataPath, "artifact-mounts"));
  // ArtifactMountStore serializes reset() ahead of every mount via its internal queue, so starting
  // the reset without awaiting keeps startup disk rm/mkdir off the window-creation critical path.
  void store.reset().catch((error: unknown) => {
    options.logger.warn(
      `[artifacts] could not reset mounts: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const tickets = new ArtifactFileTickets((source, current) => store.mountFiles(source, current));
  const visualReplyPreview = createVisualReplyPreviewService({ store, logger: options.logger });
  installArtifactSession({
    store,
    logger: options.logger,
    ...(options.resolveInitialTheme ? { resolveInitialTheme: options.resolveInitialTheme } : {}),
  });
  registerArtifactIpcHandlers({
    store,
    tickets,
    isAppUrl: options.isAppUrl,
    logger: options.logger,
    afterMount: () => syncArtifactPartitionProxy(store, options.logger),
  });
  return { tickets, visualReplyPreview };
}

/** `will-attach-webview` branch for the artifact partition. Returns false when the guest is refused. */
export function applyArtifactWebviewAttach(
  webPreferences: Record<string, unknown>,
  params: Record<string, string | undefined>,
  logger: { warn: (message: string) => void },
): boolean {
  const decision = applyArtifactWebviewAttachPolicy(
    webPreferences,
    params,
    MCP_APP_BRIDGE_PRELOAD_PATH,
    LIVE_ARTIFACT_BRIDGE_PRELOAD_PATH,
  );
  if (!decision.allow) logger.warn(`[artifacts] blocked webview: ${decision.reason}`);
  return decision.allow;
}

export { ARTIFACT_PARTITION, isArtifactGuestWebContents };
