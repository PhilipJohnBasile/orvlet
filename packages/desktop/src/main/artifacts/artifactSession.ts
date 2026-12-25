import {
  app,
  nativeTheme,
  session as electronSession,
  type Session,
  type WebContents,
} from "electron";
import { ARTIFACT_PARTITION, ARTIFACT_SCHEME } from "@orvlet/shared/artifacts";
import type { ArtifactMountStore } from "./artifactMountStore.js";
import { createArtifactProtocolHandler } from "./artifactProtocolHandler.js";
import type { PluginSandboxInitialTheme } from "./mcpAppHostPage.js";
import {
  ARTIFACT_WEBRTC_IP_HANDLING_POLICY,
  buildArtifactProxyConfig,
  decideArtifactPartitionRequest,
  isArtifactNavigationAllowed,
} from "./artifactSandboxPolicy.js";
import { isArtifactCdnRequestBlockedByRestrictedProfile } from "../desktopNetworkPolicy.js";

interface ArtifactLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

let installedSession: Session | null = null;
let proxySync: Promise<void> = Promise.resolve();
let appliedBypassRules: string | null = null;

export function getArtifactSession(): Session {
  return electronSession.fromPartition(ARTIFACT_PARTITION);
}

export function isArtifactGuestWebContents(contents: WebContents): boolean {
  return installedSession !== null && contents.session === installedSession;
}

/**
 * The artifact partition (specs/artifacts.md): default-deny permissions and devices, every request
 * cancelled except the artifact scheme (and CDN URLs the user approved per artifact), no downloads,
 * no popups, no navigation to another origin, and no WebRTC path out of the partition (blackhole
 * proxy plus `disable_non_proxied_udp`). Idempotent.
 */
export function installArtifactSession(options: {
  store: ArtifactMountStore;
  logger: ArtifactLogger;
  resolveInitialTheme?: () => PluginSandboxInitialTheme;
}): Session {
  const artifactSession = getArtifactSession();
  if (installedSession === artifactSession) return artifactSession;
  installedSession = artifactSession;
  const { logger, store } = options;
  const resolveInitialTheme =
    options.resolveInitialTheme ?? (() => (nativeTheme.shouldUseDarkColors ? "dark" : "light"));

  artifactSession.setPermissionRequestHandler((_contents, permission, callback) => {
    logger.info(`[artifacts] denied permission request: ${permission}`);
    callback(false);
  });
  artifactSession.setPermissionCheckHandler(() => false);
  artifactSession.setDevicePermissionHandler(() => false);
  artifactSession.setDisplayMediaRequestHandler((_request, callback) => {
    // An empty answer denies screen capture.
    callback({});
  });
  artifactSession.on("will-download", (event) => {
    event.preventDefault();
    logger.info("[artifacts] cancelled a download from an artifact");
  });
  artifactSession.webRequest.onBeforeRequest((details, callback) => {
    const pageUrl = details.webContents?.getURL() ?? null;
    const decision = decideArtifactPartitionRequest(
      { url: details.url, resourceType: details.resourceType, pageUrl },
      (host, versionHash) => store.approvedCdnUrls(host, versionHash),
      isArtifactCdnRequestBlockedByRestrictedProfile,
    );
    if (decision === "cancel" && !details.url.startsWith(`${ARTIFACT_SCHEME}:`)) {
      logger.info(
        `[artifacts] blocked ${details.resourceType} request to ${safeOrigin(details.url)}`,
      );
    }
    callback({ cancel: decision === "cancel" });
  });
  artifactSession.protocol.handle(
    ARTIFACT_SCHEME,
    createArtifactProtocolHandler(store, { resolveInitialTheme }),
  );
  void syncArtifactPartitionProxy(store, logger);

  app.on("web-contents-created", (_event, contents) => {
    if (contents.session !== artifactSession) return;
    contents.setWebRTCIPHandlingPolicy(ARTIFACT_WEBRTC_IP_HANDLING_POLICY);
    contents.setWindowOpenHandler(() => ({ action: "deny" }));
    const guard = (event: { preventDefault: () => void }, url: string) => {
      if (!isArtifactNavigationAllowed(contents.getURL(), url)) {
        event.preventDefault();
        logger.info(`[artifacts] blocked navigation to ${safeOrigin(url)}`);
      }
    };
    contents.on("will-navigate", guard);
    contents.on("will-redirect", guard);
    contents.on("will-attach-webview", (event) => event.preventDefault());
  });
  return artifactSession;
}

/**
 * Points the partition at the blackhole proxy, bypassing only approved CDN origins. Mounting awaits
 * this before it returns a URL, so a page never loads before its approvals are in the proxy rules.
 */
export function syncArtifactPartitionProxy(
  store: ArtifactMountStore,
  logger: ArtifactLogger,
): Promise<void> {
  proxySync = proxySync.then(async () => {
    if (!installedSession) return;
    const config = buildArtifactProxyConfig(store.allApprovedCdnUrls());
    if (config.proxyBypassRules === appliedBypassRules) return;
    try {
      await installedSession.setProxy(config);
      appliedBypassRules = config.proxyBypassRules;
    } catch (error) {
      logger.warn(
        `[artifacts] could not apply the partition proxy: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  });
  return proxySync;
}

function safeOrigin(value: string): string {
  try {
    const url = new URL(value);
    return url.origin === "null" ? `${url.protocol}` : url.origin;
  } catch {
    return "invalid-url";
  }
}
