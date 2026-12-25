/**
 * Local-first loopback preview tunnel & remote environment port forwarding contracts
 * (specs/preview-loopback-tunnel.md). Pure, browser-safe schemas, constants and decisions.
 */
import { z } from "zod";
import type { ManagedRequirements } from "./managed-requirements.js";

/** Authenticated WebSocket endpoint on the host's pinned HTTPS Remote Control listener. */
export const PREVIEW_TUNNEL_ROUTE = "/api/preview/tunnel";

/**
 * Structured response header returned (HTTP 403, pre-upgrade) when the requested port is refused
 * (either the server's own `servedPort` or nothing listening on `127.0.0.1` / `::1`).
 */
export const PREVIEW_TUNNEL_PORT_REFUSED_HEADER = "x-orvlet-tunnel-port-refused";

/**
 * Structured response header returned (HTTP 403, pre-upgrade) when the preview tunnel is disabled
 * by user settings, managed policy, or fail-closed unreadable policy/settings.
 */
export const PREVIEW_TUNNEL_DISABLED_HEADER = "x-orvlet-tunnel-disabled";

/** Scope required on the paired device token to open raw loopback TCP tunnels. */
export const PREVIEW_TUNNEL_REQUIRED_SCOPE = "terminal:operate" as const;

/** Bounded send-buffer high-water mark (`1 MiB`) for stream pause/resume backpressure. */
export const PREVIEW_TUNNEL_SEND_HIGH_WATER_BYTES = 1024 * 1024;

/** Bounded timeout for pre-upgrade loopback TCP dialing. */
export const PREVIEW_TUNNEL_CONNECT_TIMEOUT_MS = 5_000;

/** Maximum concurrent local connections accepted per forwarded port. */
export const PREVIEW_TUNNEL_MAX_FORWARD_CONNECTIONS = 64;

export const previewTunnelPortSchema = z.number().int().min(1).max(65_535);

export function isValidTunnelPort(port: number): boolean {
  return Number.isInteger(port) && port >= 1 && port <= 65_535;
}

/** Parses a `port` query parameter into a valid TCP port (1..65535), or null. */
export function parsePreviewTunnelPort(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!/^\d{1,5}$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return isValidTunnelPort(parsed) ? parsed : null;
}

/** Whether a hostname refers strictly to loopback (`localhost`, `*.localhost`, `127.0.0.0/8`, `::1`). */
export function isLoopbackHostname(rawHostname: string): boolean {
  const normalized = rawHostname.trim().toLowerCase().replace(/^\[|\]$/gu, "").replace(/\.$/u, "");
  if (!normalized) return false;
  if (normalized === "localhost" || normalized.endsWith(".localhost")) return true;
  if (normalized === "::1" || normalized === "0:0:0:0:0:0:0:1") return true;
  if (/^127\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u.test(normalized)) {
    return true;
  }
  return false;
}

const PREVIEW_URL_SCHEMES = new Set(["http:", "https:", "ws:", "wss:"]);

/**
 * Extracts the remote loopback port from a preview URL (`http`, `https`, `ws`, `wss` on a loopback host),
 * or returns null if the URL is not a valid loopback preview URL.
 */
export function extractLoopbackPreviewPort(rawUrl: string): number | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!PREVIEW_URL_SCHEMES.has(parsed.protocol)) return null;
  if (!isLoopbackHostname(parsed.hostname)) return null;
  if (parsed.port) {
    return parsePreviewTunnelPort(parsed.port);
  }
  return parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80;
}

/**
 * Rewrites a remote loopback preview URL onto a local ephemeral loopback port (`127.0.0.1:<localPort>`),
 * preserving protocol, pathname, query string, and hash.
 */
export function rewriteLoopbackPreviewUrl(remoteUrl: string, localPort: number): string | null {
  if (!isValidTunnelPort(localPort)) return null;
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl);
  } catch {
    return null;
  }
  if (!PREVIEW_URL_SCHEMES.has(parsed.protocol)) return null;
  if (!isLoopbackHostname(parsed.hostname)) return null;
  parsed.hostname = "127.0.0.1";
  parsed.port = String(localPort);
  return parsed.toString();
}

export type PreviewTunnelPolicyReason =
  | "allowed"
  | "setting-off"
  | "managed-policy-disabled"
  | "policy-unreadable"
  | "settings-unreadable";

export interface PreviewTunnelPolicyDecision {
  allowed: boolean;
  reason: PreviewTunnelPolicyReason;
}

/**
 * Fail-closed admission check for the loopback preview tunnel (specs/preview-loopback-tunnel.md).
 * Any unreadable/invalid settings or policy fails CLOSED (`allowed: false`).
 * Managed policy (`managed-requirements.json` or `managed-settings.json`) always wins over user settings.
 */
export function allowsPreviewTunnel(input: {
  settings?: { enablePreviewTunnel?: boolean } | null;
  settingsUnreadable?: boolean;
  managedPolicySettings?: { enablePreviewTunnel?: boolean } | null;
  managedPolicyError?: string | null;
  managedRequirements?: ManagedRequirements | null;
  managedRequirementsError?: string | null;
}): PreviewTunnelPolicyDecision {
  if (input.managedPolicyError || input.managedRequirementsError) {
    return { allowed: false, reason: "policy-unreadable" };
  }
  if (
    input.managedRequirements?.enablePreviewTunnel === false ||
    input.managedRequirements?.allowRemoteAccess === false
  ) {
    return { allowed: false, reason: "managed-policy-disabled" };
  }
  if (input.managedPolicySettings?.enablePreviewTunnel === false) {
    return { allowed: false, reason: "managed-policy-disabled" };
  }
  if (input.settingsUnreadable || !input.settings) {
    return { allowed: false, reason: "settings-unreadable" };
  }
  if (input.settings.enablePreviewTunnel !== true) {
    return { allowed: false, reason: "setting-off" };
  }
  return { allowed: true, reason: "allowed" };
}

export const peerPortForwardSchema = z
  .object({
    environmentId: z.string().min(1).max(64),
    environmentName: z.string().min(1).max(128),
    remotePort: previewTunnelPortSchema,
    localPort: previewTunnelPortSchema,
    localUrl: z.string().min(1).max(256),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type PeerPortForward = z.infer<typeof peerPortForwardSchema>;

export const openPeerPortForwardRequestSchema = z
  .object({
    environmentId: z.string().min(1).max(64),
    remotePort: previewTunnelPortSchema,
    localPort: previewTunnelPortSchema.optional(),
  })
  .strict();
export type OpenPeerPortForwardRequest = z.infer<typeof openPeerPortForwardRequestSchema>;

export const closePeerPortForwardRequestSchema = z
  .object({
    environmentId: z.string().min(1).max(64),
    remotePort: previewTunnelPortSchema,
  })
  .strict();
export type ClosePeerPortForwardRequest = z.infer<typeof closePeerPortForwardRequestSchema>;

export const mapPeerPreviewUrlRequestSchema = z
  .object({
    environmentId: z.string().min(1).max(64),
    url: z.string().trim().min(1).max(4096),
  })
  .strict();
export type MapPeerPreviewUrlRequest = z.infer<typeof mapPeerPreviewUrlRequestSchema>;

export interface MapPeerPreviewUrlResult {
  url: string;
  forward: PeerPortForward;
}
