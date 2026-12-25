import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import type { ProxyConfig, Session } from "electron";
import { EMBEDDED_BROWSER_PARTITION } from "./browserDataManager.js";
import { currentOfflineModeState, recordNetworkDecision } from "@orvlet/shared/offline-guard";
import { isLocalOnlyUrl } from "@orvlet/shared/offline-mode";
import { isRestrictedEmbedAllowed, startRestrictedProfileWatch } from "./restrictedProfileMain.js";
import {
  createCustomCaVerifier,
  type CustomCaRejectionReason,
  type CustomCaVerifierOptions,
} from "./network/x509CustomCaVerifier.js";

interface DesktopNetworkPolicySettings {
  httpProxy?: string;
  httpProxyNoProxy?: string;
  httpProxyCaCertPath?: string;
  embeddedBrowserAllowInsecureCertificates?: boolean;
}

/**
 * Set the page agent to leave the underlying mode.
 *
 * `direct` is Electron's "no proxy" mode; it will be blocked together with the local system agent;
 * `system` reads the OS network (macOS network proxy settings),
 * and is unrelated to the shell's `HTTP_PROXY` environment variable, so it does not violate the shell's "not inherited" environment variable restrictions.
 */
type ProxyFallbackMode = "direct" | "system";

interface DesktopSessionNetworkPolicyOptions {
  /** Whether to ignore all certificate errors for the session. Only the built-in browser window can be opened. */
  allowInsecureCertificates?: boolean;
  /** Whether the page proxy is bypassed when using the underlying mode; defaults to `direct`. */
  fallbackProxyMode?: ProxyFallbackMode;
  /** Whether the restricted profile's embed filter applies (the app windows' default session). */
  restrictEmbeds?: boolean;
}

interface DesktopNetworkPolicyLogger {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
}

interface DesktopSessionProvider {
  readonly defaultSession: Session;
  fromPartition(partition: string): Session;
}

type CertificateVerifyProc = NonNullable<Parameters<Session["setCertificateVerifyProc"]>[0]>;

const USE_CHROMIUM_DEFAULT_VERIFICATION = -3;
const ACCEPT_CERTIFICATE = 0;
const CERT_AUTHORITY_INVALID = -202;

let lastEmbeddedBrowserSettings: DesktopNetworkPolicySettings | null = null;

/**
 * Applies the embedded browser's proxy and certificate policy to a per-task browser partition
 * (specs/browser-use.md, "Browser profiles"), using the settings applied at startup.
 */
export async function applyEmbeddedBrowserPartitionNetworkPolicy(
  targetSession: Session,
  logger: DesktopNetworkPolicyLogger,
): Promise<void> {
  const settings = lastEmbeddedBrowserSettings ?? {};
  await applyDesktopSessionNetworkPolicy(targetSession, settings, logger, {
    allowInsecureCertificates: settings.embeddedBrowserAllowInsecureCertificates === true,
    fallbackProxyMode: "system",
  });
}

export async function applyDesktopChromiumNetworkPolicies(
  sessionProvider: DesktopSessionProvider,
  settings: DesktopNetworkPolicySettings,
  logger: DesktopNetworkPolicyLogger,
): Promise<void> {
  lastEmbeddedBrowserSettings = { ...settings };
  // The restricted profile's embed decision is made from Main's copy of the file
  // (specs/restricted-profile.md); read it before the app windows can load anything.
  await startRestrictedProfileWatch(logger);
  const targets = [
    {
      name: "default-session",
      session: sessionProvider.defaultSession,
      allowInsecure: false,
      // Orvlet backend and model API traffic, restricted to the set-up page's manifest configuration, does not go through the local system proxy.
      fallbackProxyMode: "direct" as const,
      // The app windows: the restricted profile refuses their remote embeds below the interface.
      restrictEmbeds: true,
    },
    {
      name: "embedded-browser",
      session: sessionProvider.fromPartition(EMBEDDED_BROWSER_PARTITION),
      // After sign-in it opens only in the built-in browser window: defaultSession carries the renderer's Orvlet backend and model API.
      // Allowing that traffic means the whole application loses TLS protection, which is disproportionate to an "access the internet test site" request.
      allowInsecure: settings.embeddedBrowserAllowInsecureCertificates === true,
      // The built-in browser is the user's own browsing window; it remains free to follow the system proxy, consistent with the local browser;
      // Otherwise, sites that require a proxy to access will only get ERR_CONNECTION_TIMED_OUT, leaving users with no way out.
      fallbackProxyMode: "system" as const,
      restrictEmbeds: false,
    },
  ] as const;

  await Promise.all(
    targets.map(async (target) => {
      try {
        await applyDesktopSessionNetworkPolicy(target.session, settings, logger, {
          allowInsecureCertificates: target.allowInsecure,
          fallbackProxyMode: target.fallbackProxyMode,
          restrictEmbeds: target.restrictEmbeds,
        });
      } catch (error) {
        // The built-in browser uses an independent partition; in the past it was set to defaultSession; at the same time
        // A single session's startup failure must not block another window, otherwise the renderer and browser will restart.
        logger.warn(`[desktop-network] ${target.name} network policy apply failed:`, error);
      }
    }),
  );
}

async function applyDesktopSessionNetworkPolicy(
  targetSession: Session,
  settings: DesktopNetworkPolicySettings,
  logger: DesktopNetworkPolicyLogger,
  options: DesktopSessionNetworkPolicyOptions = {},
): Promise<void> {
  const proxyConfig = buildElectronProxyConfig(
    settings.httpProxy,
    settings.httpProxyNoProxy,
    options.fallbackProxyMode,
  );
  await targetSession.setProxy(proxyConfig);
  await targetSession.closeAllConnections();
  installOfflineRequestFilter(targetSession, { restrictEmbeds: options.restrictEmbeds === true });

  // Insecure certificates option takes precedence over custom CA configs to prevent unexpected rejection.
  const verifyProc = options.allowInsecureCertificates
    ? createInsecureCertificateVerifyProc()
    : createCustomCaCertificateVerifyProcFromFile(settings.httpProxyCaCertPath, logger);
  targetSession.setCertificateVerifyProc(verifyProc);

  const bypassState = proxyConfig.proxyBypassRules ? "enabled" : "disabled";
  const customCaState = verifyProc ? "enabled" : "disabled";
  logger.info(
    `[desktop-network] renderer proxy mode=${proxyConfig.mode ?? "fixed_servers"} bypass=${bypassState} customCa=${customCaState} insecureCerts=${options.allowInsecureCertificates ? "allowed" : "rejected"}`,
  );
}

const filteredSessions = new WeakSet<Session>();

/**
 * Work offline (specs/offline-mode.md): Chromium requests of the app windows and the built-in
 * browser that would leave this Mac are cancelled while the switch is on. Loopback and non-network
 * schemes (the app's own files, devtools) are never affected.
 */
export function installOfflineRequestFilter(targetSession: Session, options: { restrictEmbeds?: boolean } = {}): void {
  if (filteredSessions.has(targetSession)) return;
  filteredSessions.add(targetSession);
  targetSession.webRequest.onBeforeRequest((details, callback) => {
    const state = currentOfflineModeState();
    if (!isLocalOnlyUrl(details.url)) {
      if (state?.isOffline() === true) {
        recordNetworkDecision(details.url, "blocked", "browser");
        callback({ cancel: true });
        return;
      }
      // Restricted profile (specs/restricted-profile.md): an app window's remote image, media,
      // frame or object loads only from a host with an embed exception, whatever the interface
      // asked for (a "Load image" click included).
      if (
        options.restrictEmbeds === true &&
        RESTRICTED_EMBED_RESOURCE_TYPES.has(details.resourceType) &&
        !isRestrictedEmbedAllowed(details.url)
      ) {
        recordNetworkDecision(details.url, "blocked", "browser");
        callback({ cancel: true });
        return;
      }
      recordNetworkDecision(details.url, "allowed", "browser");
    }
    callback({});
  });
}

/** Request kinds of an app window that are embedded content (not the app's own API calls). */
const RESTRICTED_EMBED_RESOURCE_TYPES: ReadonlySet<string> = new Set([
  "image",
  "media",
  "subFrame",
  "object",
  "ping",
  "cspReport",
]);

/** Request kinds an artifact may load from a user-approved CDN (specs/artifacts.md). */
const ARTIFACT_CDN_RESOURCE_TYPES: ReadonlySet<string> = new Set(["script", "stylesheet", "font"]);

/**
 * Restricted profile (specs/restricted-profile.md): a CDN load in the artifact partition is
 * cancelled unless its host has an embed exception, even when the user approved that exact URL
 * for the artifact. The artifact partition has its own single request handler, so it asks this
 * decision instead of registering a second filter. Non-network and loopback URLs never block.
 */
export function isArtifactCdnRequestBlockedByRestrictedProfile(
  url: string,
  resourceType?: string,
): boolean {
  if (!resourceType || !ARTIFACT_CDN_RESOURCE_TYPES.has(resourceType)) return false;
  if (isLocalOnlyUrl(url)) return false;
  return !isRestrictedEmbedAllowed(url);
}

/**
 * Release all the certificate erroneous test process.
 *
 * Only for built-in browsers partition Use: From the signature certificate to the internal test site Electron `<webview>` by R
 * not getting Chrome The security page, only one empty left after being rejected chrome-error Page, the user does not release.
 */
function createInsecureCertificateVerifyProc(): CertificateVerifyProc {
  return (_request, callback) => {
    callback(ACCEPT_CERTIFICATE);
  };
}

function buildElectronProxyConfig(
  httpProxy: string | undefined,
  noProxy?: string | undefined,
  fallbackMode: ProxyFallbackMode = "direct",
): ProxyConfig {
  const proxyRules = normalizeProxyRules(httpProxy);
  if (!proxyRules) {
    // When no explicit proxy rules are configured, omit proxyBypassRules;
    // system proxy mode relies on the operating system bypass lists.
    return { mode: fallbackMode };
  }
  const proxyConfig: ProxyConfig = {
    mode: "fixed_servers",
    proxyRules,
  };
  const proxyBypassRules = normalizeProxyBypassRules(noProxy);
  if (proxyBypassRules) {
    proxyConfig.proxyBypassRules = proxyBypassRules;
  }
  return proxyConfig;
}

export interface CustomCaVerifyProcOptions extends CustomCaVerifierOptions {
  logger?: Pick<DesktopNetworkPolicyLogger, "warn">;
  onReject?: (reason: CustomCaRejectionReason) => void;
}

export function createCustomCaCertificateVerifyProcFromFile(
  caCertPath: string | undefined,
  logger: Pick<DesktopNetworkPolicyLogger, "warn">,
  options: CustomCaVerifyProcOptions = {},
): CertificateVerifyProc | null {
  const trimmed = caCertPath?.trim();
  if (!trimmed) {
    return null;
  }

  try {
    const trustedCertificates = readCustomCaCertificatesFromPem(readFileSync(trimmed, "utf8"));
    if (trustedCertificates.length === 0) {
      logger.warn(`[desktop-network] custom CA file contains no certificates: ${trimmed}`);
      return null;
    }
    return createCustomCaCertificateVerifyProc(trustedCertificates, {
      ...options,
      logger: options.logger ?? logger,
    });
  } catch (error) {
    logger.warn(`[desktop-network] failed to load custom CA file: ${trimmed}`, error);
    return null;
  }
}

function isAuthorityInvalidRequest(request: {
  errorCode?: number;
  verificationResult?: string;
}): boolean {
  const result = request.verificationResult;
  const resultMatches =
    result === undefined ||
    result === "" ||
    result === "net::ERR_CERT_AUTHORITY_INVALID" ||
    result === "ERR_CERT_AUTHORITY_INVALID";
  if (typeof request.errorCode === "number") {
    return request.errorCode === CERT_AUTHORITY_INVALID && resultMatches;
  }
  return (
    result === "net::ERR_CERT_AUTHORITY_INVALID" ||
    result === "ERR_CERT_AUTHORITY_INVALID"
  );
}

export function createCustomCaCertificateVerifyProc(
  trustedCertificates: readonly X509Certificate[],
  options: CustomCaVerifyProcOptions = {},
): CertificateVerifyProc | null {
  if (trustedCertificates.length === 0) {
    return null;
  }
  const verifier = createCustomCaVerifier(trustedCertificates, options);
  if (!verifier) {
    return null;
  }

  return (request, callback) => {
    // Only intervene for ERR_CERT_AUTHORITY_INVALID (-202). Other Chromium errors
    // (wrong hostname, expired, revoked, invalid) keep Chromium's default decision.
    if (!isAuthorityInvalidRequest(request)) {
      callback(USE_CHROMIUM_DEFAULT_VERIFICATION);
      return;
    }

    try {
      const result = verifier.verifyDetailed(request.hostname, request.certificate);
      if (result.valid) {
        callback(ACCEPT_CERTIFICATE);
        return;
      }
      options.onReject?.(result.reason);
      // Log only the non-PII reason code; never log hostnames, IPs, subjects, or PEMs.
      options.logger?.warn(`[desktop-network] custom CA rejected certificate: reason=${result.reason}`);
      callback(USE_CHROMIUM_DEFAULT_VERIFICATION);
    } catch {
      options.onReject?.("invalid_chain");
      options.logger?.warn("[desktop-network] custom CA rejected certificate: reason=invalid_chain");
      callback(USE_CHROMIUM_DEFAULT_VERIFICATION);
    }
  };
}

export function readCustomCaCertificatesFromPem(pem: string): X509Certificate[] {
  const certBlocks =
    pem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g) ?? [];
  return certBlocks.map((block) => new X509Certificate(block));
}

function normalizeProxyRules(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed) {
    return undefined;
  }

  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `http://${trimmed}`;
  try {
    const url = new URL(candidate);
    const auth = url.username ? `${url.username}${url.password ? `:${url.password}` : ""}@` : "";
    return `${url.protocol}//${auth}${url.host}`;
  } catch {
    return undefined;
  }
}

function normalizeProxyBypassRules(value: string | undefined): string | undefined {
  const tokens = value
    ?.split(",")
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens && tokens.length > 0 ? tokens.join(",") : undefined;
}
