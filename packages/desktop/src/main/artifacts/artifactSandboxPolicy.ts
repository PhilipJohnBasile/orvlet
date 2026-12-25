import { createHash } from "node:crypto";
import {
  ARTIFACT_SCHEME,
  LIVE_ARTIFACT_HOST_PREFIX,
  MCP_APP_HOST_PREFIX,
  isAllowedCdnCandidateUrl,
  isPlainArtifactHostLabel,
  parseArtifactUrl,
} from "@orvlet/shared/artifacts";

/**
 * Pure policy for the `orvlet-artifact:` sandbox (specs/artifacts.md). No Electron import, so the
 * decisions are unit tested directly.
 */

export const ARTIFACT_SCHEME_PRIVILEGE = {
  scheme: ARTIFACT_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    stream: true,
    supportFetchAPI: true,
    corsEnabled: false,
    bypassCSP: false,
    allowServiceWorkers: false,
    codeCache: false,
  },
} as const;

/** What a mounted file is, which decides its policy. */
export type ArtifactDocumentMode = "artifact" | "scriptless" | "mcp-host" | "mcp-app";

export function buildArtifactContentSecurityPolicy(
  mode: ArtifactDocumentMode,
  approvedCdnUrls: readonly string[] = [],
): string {
  const cdn = mode === "artifact" ? approvedCdnUrls.filter(isAllowedCdnCandidateUrl) : [];
  const scriptSrc =
    mode === "scriptless" || mode === "mcp-host"
      ? ["'none'"]
      : ["'self'", "'unsafe-inline'", ...cdn];
  const directives: Array<[string, string[]]> = [
    ["default-src", ["'none'"]],
    ["script-src", scriptSrc],
    ["style-src", ["'self'", "'unsafe-inline'", ...cdn]],
    ["img-src", ["'self'", "data:", "blob:"]],
    ["media-src", ["'self'", "data:", "blob:"]],
    ["font-src", ["'self'", "data:"]],
    ["connect-src", mode === "artifact" ? ["'self'"] : ["'none'"]],
    ["frame-src", mode === "mcp-host" ? ["'self'"] : ["'none'"]],
    ["child-src", mode === "mcp-host" ? ["'self'"] : ["'none'"]],
    ["worker-src", ["'none'"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'none'"]],
    ["form-action", ["'none'"]],
    ["frame-ancestors", mode === "mcp-app" ? ["'self'"] : ["'none'"]],
  ];
  return directives.map(([name, values]) => `${name} ${values.join(" ")}`).join("; ");
}

export function buildArtifactResponseHeaders(input: {
  mediaType: string;
  mode: ArtifactDocumentMode;
  approvedCdnUrls?: readonly string[];
}): Record<string, string> {
  return {
    "Content-Type": input.mediaType,
    "Content-Security-Policy": buildArtifactContentSecurityPolicy(
      input.mode,
      input.approvedCdnUrls,
    ),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Cross-Origin-Resource-Policy": "same-origin",
    "Referrer-Policy": "no-referrer",
    "X-DNS-Prefetch-Control": "off",
    "Permissions-Policy":
      "camera=(), microphone=(), geolocation=(), usb=(), serial=(), hid=(), payment=(), display-capture=()",
  };
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

/** Origin host for a task's artifacts. Valid lowercase labels pass; everything else is hashed. */
export function resolveArtifactScopeHost(scopeKey: string): string {
  if (isPlainArtifactHostLabel(scopeKey)) return scopeKey;
  return `t-${sha256Hex(`scope\0${scopeKey}`).slice(0, 40)}`;
}

/** Each MCP server/resource pair in one workspace is its own origin. */
export function resolveMcpAppHost(input: {
  workspaceKey: string;
  serverName: string;
  resourceUri: string;
}): string {
  const digest = sha256Hex(
    `mcp-app\0${input.workspaceKey}\0${input.serverName}\0${input.resourceUri}`,
  );
  return `${MCP_APP_HOST_PREFIX}${digest.slice(0, 40)}`;
}

export function isMcpAppHost(host: string): boolean {
  return host.startsWith(MCP_APP_HOST_PREFIX);
}

const LIVE_ARTIFACT_ID_PATTERN = /^[a-f0-9]{24}$/;

/** Each live artifact is its own origin (specs/live-artifacts.md). */
export function resolveLiveArtifactHost(scopeKey: string, artifactId: string): string {
  if (!LIVE_ARTIFACT_ID_PATTERN.test(artifactId)) throw new Error("Invalid live artifact id");
  const digest = sha256Hex(`live-artifact\0${scopeKey}\0${artifactId}`);
  return `${LIVE_ARTIFACT_HOST_PREFIX}${digest.slice(0, 40)}`;
}

export function isLiveArtifactHost(host: string): boolean {
  return host.startsWith(LIVE_ARTIFACT_HOST_PREFIX);
}

const CDN_RESOURCE_TYPES = new Set(["script", "stylesheet", "font"]);

/**
 * The partition's request filter: only `orvlet-artifact:` requests pass, plus exact CDN URLs the
 * user approved for the artifact whose page makes the request (script, stylesheet, font only).
 * An approved CDN load is still cancelled while the restricted profile blocks its host
 * (specs/restricted-profile.md); the approval itself is untouched.
 */
export function decideArtifactPartitionRequest(
  request: { url: string; resourceType?: string; pageUrl?: string | null },
  lookupApprovedCdnUrls: (host: string, versionHash: string) => readonly string[],
  isBlockedByRestrictedProfile: (url: string, resourceType?: string) => boolean = () => false,
): "allow" | "cancel" {
  if (request.url.startsWith(`${ARTIFACT_SCHEME}://`)) {
    return parseArtifactUrl(request.url) ? "allow" : "cancel";
  }
  if (!request.pageUrl || !isAllowedCdnCandidateUrl(request.url)) return "cancel";
  if (!request.resourceType || !CDN_RESOURCE_TYPES.has(request.resourceType)) return "cancel";
  const page = parseArtifactUrl(request.pageUrl);
  if (!page || isMcpAppHost(page.host)) return "cancel";
  if (!lookupApprovedCdnUrls(page.host, page.versionHash).includes(request.url)) return "cancel";
  return isBlockedByRestrictedProfile(request.url, request.resourceType) ? "cancel" : "allow";
}

/**
 * Proxy for the artifact partition. `webRequest` filtering does not see WebRTC, so the partition
 * routes every connection to an unreachable proxy (`<-loopback>` removes Chromium's implicit
 * loopback bypass) and each guest uses the `disable_non_proxied_udp` WebRTC policy. Together no
 * STUN/TURN or peer traffic leaves the partition. Only the exact origins of CDN files the user
 * approved bypass the proxy, so approved CDN files still load (specs/artifacts.md).
 */
export const ARTIFACT_BLACKHOLE_PROXY = "http://0.0.0.0:0";
export const ARTIFACT_WEBRTC_IP_HANDLING_POLICY = "disable_non_proxied_udp";

export function buildArtifactProxyConfig(approvedCdnUrls: Iterable<string>): {
  mode: "fixed_servers";
  proxyRules: string;
  proxyBypassRules: string;
} {
  const bypass = new Set<string>();
  for (const value of approvedCdnUrls) {
    if (!isAllowedCdnCandidateUrl(value)) continue;
    const url = new URL(value);
    bypass.add(`https://${url.hostname}:${url.port || "443"}`);
  }
  return {
    mode: "fixed_servers",
    proxyRules: ARTIFACT_BLACKHOLE_PROXY,
    proxyBypassRules: ["<-loopback>", ...[...bypass].sort()].join(";"),
  };
}

/** An artifact guest may only move within its own origin (another version of the same artifact). */
export function isArtifactNavigationAllowed(currentUrl: string, targetUrl: string): boolean {
  const current = parseArtifactUrl(currentUrl);
  const target = parseArtifactUrl(targetUrl);
  if (!target) return false;
  if (!current) return true;
  return current.host === target.host;
}

export interface ArtifactWebviewParams {
  partition?: string;
  src?: string;
  [key: string]: string | undefined;
}

export interface ArtifactWebviewPreferences {
  preload?: string;
  [key: string]: unknown;
}

/**
 * `will-attach-webview` rules for the artifact partition: only an `orvlet-artifact:` URL, no
 * renderer-supplied preload, hardened preferences, no popups. MCP App hosts get Main's bridge preload
 * and live artifact hosts get Main's live bridge preload (specs/live-artifacts.md).
 */
export function applyArtifactWebviewAttachPolicy(
  webPreferences: ArtifactWebviewPreferences,
  params: ArtifactWebviewParams,
  bridgePreloadPath: string,
  liveBridgePreloadPath?: string,
): { allow: true } | { allow: false; reason: string } {
  const target = parseArtifactUrl(params.src ?? "");
  delete webPreferences.preload;
  delete (webPreferences as { preloadURL?: unknown }).preloadURL;
  webPreferences.contextIsolation = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.nodeIntegrationInWorker = false;
  webPreferences.sandbox = true;
  webPreferences.webSecurity = true;
  webPreferences.allowRunningInsecureContent = false;
  webPreferences.webviewTag = false;
  webPreferences.disableDialogs = true;
  webPreferences.navigateOnDragDrop = false;
  webPreferences.spellcheck = false;
  delete params.preload;
  delete params.webpreferences;
  delete params.nodeintegration;
  delete params.nodeintegrationinsubframes;
  delete params.disablewebsecurity;
  delete params.allowpopups;
  delete params.plugins;
  if (!target) return { allow: false, reason: "not an orvlet-artifact URL" };
  if (isMcpAppHost(target.host)) {
    if (target.path !== "index.html") return { allow: false, reason: "not an MCP App host page" };
    webPreferences.preload = bridgePreloadPath;
  } else if (isLiveArtifactHost(target.host)) {
    if (!liveBridgePreloadPath) return { allow: false, reason: "live artifacts are not available" };
    webPreferences.preload = liveBridgePreloadPath;
  }
  return { allow: true };
}
