/* eslint-disable max-lines -- every route of the paired-device API (including resumable uploads) keeps its request checks beside it. */
// The HTTPS listener for paired devices (specs/remote-control.md, "Transport and security" and
// "HTTP API"). It checks every request (rate, Host, Origin, Sec-Fetch-Site, body, token) and then
// asks the backend; it owns no task state. Electron-free so it can be tested end to end.
import { handleBrowserTabsRoute, type BrowserTabsBackend } from "./remoteControlBrowserTabs.js";
import { createServer, type Server } from "node:https";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { PREVIEW_TUNNEL_ROUTE } from "@orvlet/shared/preview-tunnel";
import type { PreviewTunnelServer } from "./previewTunnelServer.js";
import { writeHttpUpgradeRejection } from "./previewTunnelWs.js";
import {
  remoteArtifactSuggestionRequestSchema,
  type RemoteArtifactSuggestionRequest,
  normalizeRemoteDeviceName,
  deriveRemoteDeviceName,
  remoteControlActionRequestSchema,
  remoteControlStartRequestSchema,
  type RemoteControlActionOutcome,
  type RemoteControlActionRequest,
  type RemoteControlStartOutcome,
  type RemoteControlStartRequest,
  type RemoteProviderLimit,
  type RemoteTaskSummary,
} from "@orvlet/shared";
import { deviceScopes, describeGrant, hasScope, requiredSourceControlScope, sourceControlRequestSchema, transitivePairingBrokerRequestSchema, type EnvironmentScope, type PeerOutgoingLinkSummary, type PeerReadOnlyThreadSummary, type PeerResourceReport, type PeerUsageAnswer, type SourceControlAnswer, type SourceControlDeniedCode, type SourceControlRequest, type TransitivePairingBrokerRequest, type TransitivePairingBrokerResponse, type TransitivePairingDeniedCode } from "@orvlet/shared/peer-environments";
import { resolveApiRouteScopePolicy, type ApiRouteScopePolicy } from "./remoteControlRouteScopes.js";
export { resolveApiRouteScopePolicy, type ApiRouteScopePolicy } from "./remoteControlRouteScopes.js";
import { verifyRawDeviceToken, type PairingAttempt, type RemoteControlRateLimiter } from "./remoteControlAuth.js";
import { resolveAllowedHostsForListener } from "./peerHostResolution.js";
import {
  computeJwkThumbprint,
  deviceSessionExpiryView,
  DpopReplayCache,
  isDeviceSessionExpired,
  parseAuthorizationHeader,
  SESSION_EXPIRES_HEADER,
  verifyDpopProof,
} from "./peerSessionRenewal.js";
import {
  MAX_REMOTE_UPLOAD_CHUNK_BYTES,
  type RemoteUploadAppendResult,
  type RemoteUploadBeginInput,
  type RemoteUploadStatus,
} from "./remoteControlUploads.js";
import { checkRemoteControlRequestHeaders, formatRemoteControlHost } from "./remoteControlNetwork.js";
import type { RemoteDeviceRecord } from "./remoteControlStore.js";
import type { VersionedValue } from "./remoteControlVersioned.js";
import type { ArtifactReadAnswer, ArtifactSuggestAnswer, RemoteArtifactListEntry } from "./remoteControlArtifactShares.js";
import type { RemoteBrowserChannel } from "./remoteControlBrowserChannel.js";
import { REMOTE_CONTROL_WEB_ASSETS } from "./remoteControlWebAssets.js";
import type { RemoteMcpRouter } from "./ports.js";
import { devicePhoneAccess, type PhoneRouteReply, type PhoneRoutes } from "./remoteControlPhoneRoutes.js";

export const MAX_BODY_BYTES = 16 * 1024;
export const LONG_POLL_MS = 25_000;
/** How long a refresh waits for the Mac's windows to report again. */
export const LIMITS_REFRESH_WAIT_MS = 6_000;

import type { RemoteTaskDetailState } from "./ports.js";
export type { RemoteTaskDetailState } from "./ports.js";

export interface RemoteDevice {
  id: string;
  name: string;
}

export interface RemoteControlHttpBackend {
  now(): number;
  hostInfo(): { name: string; version: string };
  /** The host's current LAN and Tailscale addresses, so a client can learn routes (rows 3024, 3064). */
  hostAddresses?(): Array<{ kind: "lan" | "tailscale"; host: string; port: number }>;
  /** Hosts this device may cycle to (row 3221, "Cycle host"); absent lists only this Mac. */
  hostsForDevice?(device: RemoteDeviceRecord): Array<{ id: string; name: string }>;
  /** Relays one task request to a peer host after re-checking both grants (row 3221); absent answers 404. */
  hostCall?(
    device: RemoteDeviceRecord,
    hostId: string,
    input: { method: "GET" | "POST"; path: string; body?: unknown; timeoutMs: number },
  ): Promise<{ status: number; body: unknown }>;
  /** Peer endpoints (specs/peer-environments.md): resources, usage, routed source control, threads, topology, transitive pairing. */
  peerResources?(): PeerResourceReport;
  peerUsage?(): Promise<PeerUsageAnswer>;
  peerReadOnlyThreads?(): { threads: PeerReadOnlyThreadSummary[]; truncated: boolean };
  peerOutgoingLinks?(): { ok: true; links: PeerOutgoingLinkSummary[] } | { ok: false; deniedCode: TransitivePairingDeniedCode; message: string };
  brokerTransitivePairing?(
    request: TransitivePairingBrokerRequest,
    caller: RemoteDeviceRecord,
  ): Promise<
    | { ok: true; response: TransitivePairingBrokerResponse }
    | { ok: false; deniedCode: TransitivePairingDeniedCode; message: string }
  >;
  peerSourceControlStatus?(
    device: RemoteDevice,
  ): Promise<{ level: string; verifiedAt: number | null } | { deniedCode: SourceControlDeniedCode; message: string }>;
  peerSourceControl?(request: SourceControlRequest, device: RemoteDevice): Promise<SourceControlAnswer>;
  /** Shared DPoP replay cache; defaults to a per-listener cache when absent. */
  dpopReplayCache?: DpopReplayCache;
  /** Sliding auto-renewal hook called on authenticated traffic; returns updated expiry when applicable. */
  maybeRenewSession?(device: RemoteDeviceRecord): Promise<{ expiresAt: number; maxExpiresAt: number; renewed: boolean } | null>;
  /** Explicit session renewal (`POST /api/v1/session/renew`). */
  renewSession?(
    device: RemoteDeviceRecord,
  ): Promise<
    | { ok: true; expiresAt: number; maxExpiresAt: number; renewed: boolean }
    | { ok: false; status: 400 | 401; message: string }
  >;
  /** Rebinds a DPoP session to a new public key without extending it (CAS on expectedJkt). */
  rotateDpopKey?(
    device: RemoteDeviceRecord,
    newJkt: string,
    expectedJkt?: string,
  ): Promise<{ ok: true; expiresAt: number; maxExpiresAt: number } | { ok: false; status: 400 | 401 | 409; message: string }>;
  /** The host's environment-owned browser tabs (row 3028); absent answers 404. */
  browserTabs?: BrowserTabsBackend;
  devices(): readonly RemoteDeviceRecord[];
  touch(device: RemoteDeviceRecord): void;
  pair(input: {
    code: string;
    deviceName: string;
    source: string;
    /** Set when the other Orvlet links its environment instead of pairing a person's device. */
    link?: { access: "full" | "limited" | "read"; machine: string };
    /** RFC 7638 JWK thumbprint when the direct client binds its session with a DPoP proof. */
    dpopJkt?: string;
  }): Promise<
    | { ok: true; token: string; device: RemoteDevice; link?: { access: string; machine: string; expiresAt?: number; maxExpiresAt?: number }; session?: { expiresAt: number; maxExpiresAt: number } }
    | { ok: false; reason: Exclude<PairingAttempt, { ok: true }>["reason"] | "linksOff" | "notLink" }
  >;
  signOut(device: RemoteDeviceRecord): Promise<void>;
  /** Aborts when the device is revoked, so its pending requests end. */
  deviceSignal(deviceId: string): AbortSignal;
  answerAccess?(deviceId: string): { enabled: boolean; changed: AbortSignal; version: number };
  tasks: VersionedValue<RemoteTaskSummary[]>;
  /** Provider limits the Mac already knows (row 3163); absent in older backends. */
  limits?: VersionedValue<RemoteProviderLimit[]>;
  refreshLimits?(): void;
  /** Starts or renews watching a task; null when no window reported it. */
  watchTask(taskId: string): VersionedValue<RemoteTaskDetailState> | null;
  act(
    taskId: string,
    request: RemoteControlActionRequest,
    device: RemoteDevice,
  ): Promise<{ outcome: RemoteControlActionOutcome; message?: string }>;
  /** Allowed projects open on the Mac now, and the configured models. */
  startOptions(): Promise<RemoteStartOptions>;
  /** Starts a task; `limited` is 429, `unpaired` is 401. */
  startTask(request: RemoteControlStartRequest, device: RemoteDevice): Promise<RemoteStartAnswer>;
  /** Resumable uploads (row 2683); absent in older backends. */
  beginUpload?(device: RemoteDevice, input: RemoteUploadBeginInput): Promise<RemoteUploadStatus | null>;
  uploadStatus?(device: RemoteDevice, uploadId: string): Promise<RemoteUploadStatus | null>;
  appendUpload?(
    device: RemoteDevice,
    uploadId: string,
    offset: number,
    bytes: Uint8Array,
  ): Promise<RemoteUploadAppendResult>;
  abortUpload?(device: RemoteDevice, uploadId: string): Promise<boolean>;
  /** Shared artifacts (specs/remote-control-shared-artifacts-row1364.md); absent in older backends. */
  listArtifacts?(device: RemoteDevice): RemoteArtifactListEntry[];
  readArtifact?(shareId: string, device: RemoteDevice): Promise<ArtifactReadAnswer>;
  suggestArtifact?(shareId: string, request: RemoteArtifactSuggestionRequest, device: RemoteDevice): ArtifactSuggestAnswer;
  /** Pull requests for offline reading on the phone (row 3051); absent where this Mac offers none. */
  listPullRequests?(device: RemoteDevice): Promise<RemotePullRequestSummary[]>;
  readPullRequest?(key: string, device: RemoteDevice): Promise<RemotePullRequestDetail | null>;
  /** Events and answers of a browser tab this device controls (row 3055); absent where the Mac offers none. */
  browser?: RemoteBrowserChannel;
  /** OAuth-protected remote MCP endpoint (specs/remote-mcp-oauth.md, row 3060); absent answers 404. */
  remoteMcp?(): RemoteMcpRouter | null;
  /** Dictation, the device stream and the opt-in workspace, schedule and settings pages (rows 3157, 3162, 3218-3220). */
  phoneRoutes?: PhoneRoutes;
  /** Local-first raw-TCP-over-WebSocket loopback preview tunnel (specs/preview-loopback-tunnel.md). */
  previewTunnel?: PreviewTunnelServer;
}

/** One pull request in the phone's list. `key` is opaque and names the workspace and number on the Mac. */
export interface RemotePullRequestSummary {
  key: string;
  repository: string;
  number: number;
  title: string;
  state: string;
  author: string;
  updatedAt: string;
}

/** A pull request as the phone caches it: text only, bounded (the Mac cuts the diff into pages). */
export interface RemotePullRequestDetail extends RemotePullRequestSummary {
  body: string;
  guide: string | null;
  files: Array<{ path: string; additions: number; deletions: number }>;
  diffPages: string[];
}

export type RemoteStartProjectIcon = { kind: "emoji"; value: string } | { kind: "monogram"; color: string; text?: string } | { kind: "image"; dataUrl: string };

export interface RemoteStartOptions {
  /** Pinned first, archived left out (row 3039); a small image icon (a png, jpeg, webp or gif data URL) is sent and shown beside the picker. */
  projects: Array<{ id: string; name: string; remote: boolean; pinned?: boolean; icon?: RemoteStartProjectIcon }>;
  models: Array<{ provider: string; model: string; label: string }>;
  mode: "ask";
}

export type RemoteStartAnswer =
  | { kind: "result"; outcome: RemoteControlStartOutcome; taskId?: string; message?: string }
  | { kind: "limited"; message: string }
  | { kind: "unpaired" };

export interface RemoteControlListener {
  readonly port: number;
  /** Also accepts this exact Host (the Tailscale HTTPS name); empty or null removes it (row 3153). */
  setExtraHost(host: string | null): void;
  /** Also accepts these exact Host values (the user's allowed names, row 3024); replaces the previous list. */
  setAllowedHosts(hosts: readonly string[]): void;
  /** Closes the listener and every open connection and pending request. */
  close(): Promise<void>;
}

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const SECURITY_HEADERS: Record<string, string> = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy": "camera=(), microphone=(), geolocation=()",
};

const PAGE_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function send(response: ServerResponse, status: number, body: string | Buffer, contentType: string, extra: Record<string, string> = {}) {
  if (response.headersSent) return;
  response.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": contentType, ...extra });
  response.end(body);
}

function sendJson(response: ServerResponse, status: number, value: unknown) {
  send(response, status, JSON.stringify(value), "application/json; charset=utf-8");
}

/** A picker answer carries the chosen files' bytes (base64), so this one route allows a larger body. */
const BROWSER_BODY_BYTES = 8 * 1024 * 1024;

async function readJsonBody(request: IncomingMessage, limit: number = MAX_BODY_BYTES): Promise<unknown> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") throw new HttpError(415, "Send JSON.");
  const declared = Number(request.headers["content-length"] ?? "0");
  if (declared > limit) throw new HttpError(413, "The request is too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > limit) throw new HttpError(413, "The request is too large.");
    chunks.push(buffer);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new HttpError(400, "The request is not valid JSON.");
  }
}

async function readUploadChunk(request: IncomingMessage): Promise<Uint8Array> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/octet-stream") throw new HttpError(415, "Send the file chunk as application/octet-stream.");
  const declared = Number(request.headers["content-length"] ?? "0");
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > MAX_REMOTE_UPLOAD_CHUNK_BYTES) {
    throw new HttpError(413, "The chunk is empty or too large.");
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_REMOTE_UPLOAD_CHUNK_BYTES) throw new HttpError(413, "The chunk is too large.");
    chunks.push(buffer);
  }
  if (size !== declared) throw new HttpError(400, "The chunk did not arrive completely.");
  return Buffer.concat(chunks);
}

async function readRawBody(request: IncomingMessage, maxBytes: number, types: readonly string[]): Promise<Buffer> {
  const type = request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!types.includes(type)) throw new HttpError(415, "That content type is not accepted here.");
  const declared = Number(request.headers["content-length"] ?? "0");
  if (!Number.isSafeInteger(declared) || declared <= 0 || declared > maxBytes) throw new HttpError(413, "The request is empty or too large.");
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > maxBytes) throw new HttpError(413, "The request is too large.");
    chunks.push(buffer);
  }
  if (size !== declared) throw new HttpError(400, "The request did not arrive completely.");
  return Buffer.concat(chunks);
}

function sendReply(response: ServerResponse, reply: PhoneRouteReply) {
  if (typeof reply.body === "string" || reply.contentType === undefined) {
    send(response, reply.status, typeof reply.body === "string" ? reply.body : JSON.stringify(reply.body), reply.contentType ?? "application/json; charset=utf-8");
    return;
  }
  if (response.headersSent) return;
  response.writeHead(reply.status, { ...SECURITY_HEADERS, "Content-Type": reply.contentType, "Content-Length": String(reply.body.length) });
  response.end(reply.body);
}

function uploadOffset(request: IncomingMessage): number {
  const raw = request.headers["upload-offset"];
  const value = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new HttpError(400, "The upload offset is missing.");
  return value;
}

function parseAfter(url: URL): number | null {
  const raw = url.searchParams.get("after");
  if (raw === null) return null;
  const value = Number(raw);
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

const PAIR_REASON_STATUS: Record<string, [number, string]> = {
  noSession: [410, "Start pairing on your Mac first: Settings → Remote control → Pair a device."],
  expired: [410, "The pairing code expired. Start pairing again on your Mac."],
  wrong: [401, "That code is not right. Check the code on your Mac."],
  locked: [429, "Too many wrong codes from this device. Try again in 10 minutes."],
  exhausted: [410, "Pairing stopped after too many wrong codes. Start pairing again on your Mac."],
  linksOff: [403, "Environment links are off on the other Mac (Settings → Experimental)."],
  notLink: [409, "That pairing code is for a different kind of pairing. Start it again on the other Mac."],
};

export function startRemoteControlListener(options: {
  address: string;
  port: number;
  certificatePem: string;
  privateKeyPem: string;
  backend: RemoteControlHttpBackend;
  limiter: RemoteControlRateLimiter;
  onError?: (error: unknown) => void;
}): Promise<RemoteControlListener> {
  const { backend, limiter } = options;
  const sockets = new Set<Socket>();
  const shutdown = new AbortController();
  let expectedHost = formatRemoteControlHost(options.address, options.port);
  let extraHost: string | null = null;
  let allowedHosts: string[] = [];
  const dpopReplayCache = backend.dpopReplayCache ?? new DpopReplayCache();

  const resolvedExtraHosts = () =>
    resolveAllowedHostsForListener({
      expectedHost,
      boundPort: boundPort ?? options.port,
      certificatePem: options.certificatePem,
      extraHost,
      allowedHosts,
    });

  const requestAbsoluteUrl = (request: IncomingMessage, url: URL) => {
    const host = (request.headers.host ?? expectedHost).trim();
    return `https://${host}${url.pathname}`;
  };

  const authenticate = async (
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
    source: string,
    skipImplicitRenewal: boolean,
  ): Promise<RemoteDeviceRecord> => {
    if (limiter.isAuthLocked(source, backend.now())) {
      throw new HttpError(429, "Too many failed attempts. Try again in 10 minutes.");
    }
    const parsedAuth = parseAuthorizationHeader(request.headers.authorization);
    const device = parsedAuth ? verifyRawDeviceToken(parsedAuth.token, backend.devices()) : null;
    if (!parsedAuth || !device) {
      limiter.recordAuthFailure(source, backend.now());
      throw new HttpError(401, "This device is not paired. Pair it again.");
    }
    if (device.dpop) {
      if (parsedAuth.scheme !== "dpop") {
        limiter.recordAuthFailure(source, backend.now());
        throw new HttpError(401, "This session requires DPoP authentication.");
      }
      const dpopHeader = Array.isArray(request.headers.dpop) ? request.headers.dpop[0] : request.headers.dpop;
      const verified = verifyDpopProof({
        proof: dpopHeader,
        method: request.method ?? "GET",
        url: requestAbsoluteUrl(request, url),
        now: backend.now(),
        accessToken: parsedAuth.token,
        expectedJkt: device.dpop.jkt,
        replayCache: dpopReplayCache,
      });
      if (!verified.ok) {
        limiter.recordAuthFailure(source, backend.now());
        throw new HttpError(401, verified.reason);
      }
    } else if (parsedAuth.scheme !== "bearer") {
      limiter.recordAuthFailure(source, backend.now());
      throw new HttpError(401, "This device is not paired. Pair it again.");
    }
    if (isDeviceSessionExpired(device, backend.now())) {
      limiter.recordAuthFailure(source, backend.now());
      throw new HttpError(401, "This session expired. Pair it again.");
    }
    backend.touch(device);
    let expiresAt = deviceSessionExpiryView(device)?.expiresAt ?? null;
    if (!skipImplicitRenewal && backend.maybeRenewSession) {
      const renewed = await backend.maybeRenewSession(device);
      if (backend.deviceSignal(device.id).aborted) {
        throw new HttpError(401, "This device is not paired. Pair it again.");
      }
      if (renewed) expiresAt = renewed.expiresAt;
    }
    if (expiresAt !== null && !response.headersSent) {
      response.setHeader(SESSION_EXPIRES_HEADER, String(expiresAt));
    }
    return device;
  };

  const handleApi = async (request: IncomingMessage, response: ServerResponse, url: URL, source: string) => {
    const method = request.method ?? "GET";
    const path = url.pathname.slice("/api/v1/".length);
    if (path === "pair" && method === "POST") {
      if (limiter.isAuthLocked(source, backend.now())) {
        throw new HttpError(429, PAIR_REASON_STATUS.locked![1]);
      }
      const dpopHeader = Array.isArray(request.headers.dpop) ? request.headers.dpop[0] : request.headers.dpop;
      let dpopJkt: string | undefined;
      if (dpopHeader !== undefined) {
        const verified = verifyDpopProof({
          proof: dpopHeader,
          method: "POST",
          url: requestAbsoluteUrl(request, url),
          now: backend.now(),
          replayCache: dpopReplayCache,
        });
        if (!verified.ok) {
          limiter.recordAuthFailure(source, backend.now());
          throw new HttpError(401, verified.reason);
        }
        dpopJkt = verified.jkt;
      }
      const body = (await readJsonBody(request)) as { code?: unknown; deviceName?: unknown; link?: unknown };
      if (typeof body !== "object" || body === null || typeof body.code !== "string" || body.code.length > 32) {
        throw new HttpError(400, "Enter the pairing code.");
      }
      const fallback = deriveRemoteDeviceName(request.headers["user-agent"]);
      const deviceName = normalizeRemoteDeviceName(
        typeof body.deviceName === "string" ? body.deviceName.slice(0, 200) : undefined,
        fallback,
      );
      const linkBody = body.link as { access?: unknown; machine?: unknown } | undefined;
      const link: { access: "full" | "limited" | "read"; machine: string } | undefined =
        linkBody &&
        (linkBody.access === "full" || linkBody.access === "limited" || linkBody.access === "read") &&
        typeof linkBody.machine === "string" &&
        linkBody.machine.trim().length > 0
          ? { access: linkBody.access, machine: linkBody.machine.trim().slice(0, 64) }
          : undefined;
      if (body.link !== undefined && !link) throw new HttpError(400, "That link request is not valid.");
      const result = await backend.pair({ code: body.code, deviceName, source, ...(link ? { link } : {}), ...(dpopJkt ? { dpopJkt } : {}) });
      if (!result.ok) {
        const [status, message] = PAIR_REASON_STATUS[result.reason] ?? [401, "Pairing failed."];
        throw new HttpError(status, message);
      }
      if (result.session?.expiresAt !== undefined && !response.headersSent) {
        response.setHeader(SESSION_EXPIRES_HEADER, String(result.session.expiresAt));
      }
      sendJson(response, 200, {
        token: result.token,
        device: result.device,
        ...(result.link ? { link: result.link } : {}),
        ...(result.session ? { session: result.session } : {}),
      });
      return;
    }
    const device = await authenticate(request, response, url, source, (path === "session/renew" || path === "session/dpop/rotate") && method === "POST");
    const deviceView = { id: device.id, name: device.name };
    const grantedScopes = deviceScopes(device.scopes);
    // Deny-by-default scope gate (specs/remote-control.md, "Scoped grants and peer environments"):
    // every authenticated /api/v1/* route must match an explicit policy before any handler runs.
    const needScope = (scope: EnvironmentScope) => {
      if (!hasScope(grantedScopes, scope)) {
        throw new HttpError(403, `This device was not given the ${scope} permission.`);
      }
    };
    const routePolicy: ApiRouteScopePolicy = resolveApiRouteScopePolicy(method, path);
    if (routePolicy.kind === "unmapped") {
      throw new HttpError(404, "Not found.");
    }
    if (routePolicy.kind === "scopes") {
      for (const scope of routePolicy.scopes) needScope(scope);
    }
    const isBrowserTabsPath = path === "browser/tabs" || path.startsWith("browser/tabs/");
    const isPhoneRoute = path === "dictation" || path.startsWith("phone/");
    if (path === "session" && method === "GET") {
      const scopes = deviceScopes(device.scopes);
      const grant = describeGrant(scopes);
      const liveDevice = backend.devices().find((candidate) => candidate.id === device.id) ?? device;
      const sessionExpiry = deviceSessionExpiryView(liveDevice);
      sendJson(response, 200, {
        device: deviceView,
        host: backend.hostInfo(),
        grant: {
          scopes: grant.scopes,
          includesAccessManagement: grant.includesAccessManagement,
          canActWithAnyPermission: grant.canActWithAnyPermission,
        },
        addresses: backend.hostAddresses?.() ?? [],
        // Cycle host (row 3221): this Mac plus the peer hosts this device may relay to; ids and names only.
        hosts: backend.hostsForDevice?.(device) ?? [{ id: "local", name: backend.hostInfo().name }],
        // The opt-in pages the owner turned on for this device at the Mac; all false by default.
        access: devicePhoneAccess(device),
        features: { dictation: backend.phoneRoutes?.microphoneForPage?.() === true },
        ...(sessionExpiry ? { session: sessionExpiry } : {}),
      });
      return;
    }
    if (path === "session/renew" && method === "POST") {
      if (!backend.renewSession) throw new HttpError(404, "Not found.");
      const renewed = await backend.renewSession(device);
      if (!renewed.ok) throw new HttpError(renewed.status, renewed.message);
      if (!response.headersSent) {
        response.setHeader(SESSION_EXPIRES_HEADER, String(renewed.expiresAt));
      }
      sendJson(response, 200, {
        ok: true,
        expiresAt: renewed.expiresAt,
        maxExpiresAt: renewed.maxExpiresAt,
        renewed: renewed.renewed,
      });
      return;
    }
    if (path === "session/dpop/rotate" && method === "POST") {
      if (!backend.rotateDpopKey) throw new HttpError(404, "Not found.");
      if (!device.dpop) throw new HttpError(400, "This session does not use DPoP.");
      const expectedJkt = device.dpop.jkt;
      const token = parseAuthorizationHeader(request.headers.authorization)?.token;
      if (!token) throw new HttpError(401, "This device is not paired. Pair it again.");
      const body = (await readJsonBody(request)) as { jwk?: unknown; proof?: unknown } | null;
      if (
        typeof body !== "object" ||
        body === null ||
        typeof body.jwk !== "object" ||
        body.jwk === null ||
        typeof body.proof !== "string"
      ) {
        throw new HttpError(400, "That DPoP key rotation is not valid.");
      }
      const newJkt = computeJwkThumbprint(body.jwk);
      if (!newJkt) throw new HttpError(400, "The new DPoP key is not a usable public key.");
      const verified = verifyDpopProof({
        proof: body.proof,
        method: "POST",
        url: requestAbsoluteUrl(request, url),
        now: backend.now(),
        accessToken: token,
        expectedJkt: newJkt,
        replayCache: dpopReplayCache,
      });
      if (!verified.ok) {
        limiter.recordAuthFailure(source, backend.now());
        throw new HttpError(401, verified.reason);
      }
      const rotated = await backend.rotateDpopKey(device, newJkt, expectedJkt);
      if (!rotated.ok) throw new HttpError(rotated.status, rotated.message);
      if (!response.headersSent) {
        response.setHeader(SESSION_EXPIRES_HEADER, String(rotated.expiresAt));
      }
      sendJson(response, 200, {
        ok: true,
        expiresAt: rotated.expiresAt,
        maxExpiresAt: rotated.maxExpiresAt,
      });
      return;
    }
    if (path === "signout" && method === "POST") {
      await backend.signOut(device);
      sendJson(response, 200, { ok: true });
      return;
    }
    // Cycle host (row 3221): a task route naming another host is relayed to that peer environment.
    // This device's read/operate scope was already checked above; the backend re-checks both
    // grants, and the target host checks its own device record before its windows see anything.
    const hostParam = url.searchParams.get("host");
    if (hostParam !== null && hostParam !== "local") {
      if (!/^[0-9A-Za-z-]{1,64}$/u.test(hostParam)) throw new HttpError(400, "That host is not valid.");
      const isHostTaskRoute =
        (method === "GET" && (path === "tasks" || path === "start-options" || /^tasks\/[^/]+$/u.test(path))) ||
        (method === "POST" && (path === "tasks" || /^tasks\/[^/]+\/actions$/u.test(path)));
      if (!isHostTaskRoute) throw new HttpError(404, "Not found.");
      if (!backend.hostCall) throw new HttpError(404, "That host is not reachable from this Mac.");
      let body: unknown;
      if (method === "POST") {
        const raw = await readJsonBody(request);
        if (path === "tasks") {
          const parsed = remoteControlStartRequestSchema.safeParse(raw);
          if (!parsed.success) throw new HttpError(400, "That task cannot be started from here.");
          if (parsed.data.uploads?.length) {
            sendJson(response, 200, { outcome: "refused", message: "Attachments cannot be sent to a task on another host from this page." });
            return;
          }
          body = parsed.data;
        } else {
          const parsed = remoteControlActionRequestSchema.safeParse(raw);
          if (!parsed.success) throw new HttpError(400, "That action is not valid.");
          if (parsed.data.uploads?.length) {
            sendJson(response, 200, { outcome: "refused", message: "Attachments cannot be sent to a task on another host from this page." });
            return;
          }
          body = parsed.data;
        }
      }
      const after = parseAfter(url);
      const peerPath = "/api/v1/" + path + (method === "GET" && after !== null ? `?after=${after}` : "");
      const answer = await backend.hostCall(device, hostParam, {
        method: method as "GET" | "POST",
        path: peerPath,
        ...(body !== undefined ? { body } : {}),
        // A relayed read may long-poll on the target (25 s) and an action waits for its window (20 s).
        timeoutMs: method === "GET" ? 30_000 : 25_000,
      });
      if (backend.deviceSignal(device.id).aborted) throw new HttpError(401, "This device is not paired. Pair it again.");
      sendJson(response, answer.status, answer.body);
      return;
    }
    if (path === "uploads" && method === "POST" && backend.beginUpload) {
      const body = (await readJsonBody(request)) as { fileName?: unknown; mime?: unknown; size?: unknown };
      if (
        typeof body !== "object" ||
        body === null ||
        typeof body.fileName !== "string" ||
        typeof body.size !== "number" ||
        (body.mime !== undefined && typeof body.mime !== "string")
      ) {
        throw new HttpError(400, "Name the file and its size.");
      }
      const started = await backend.beginUpload(deviceView, {
        fileName: body.fileName,
        mime: typeof body.mime === "string" ? body.mime : "application/octet-stream",
        size: body.size,
      });
      if (!started) throw new HttpError(400, "That file cannot be uploaded: it must be a named file of at most 1 GiB.");
      sendJson(response, 201, started);
      return;
    }
    const uploadMatch = /^uploads\/([0-9a-f-]{36})$/u.exec(path);
    if (uploadMatch?.[1] && backend.uploadStatus) {
      const uploadId = uploadMatch[1];
      if (method === "GET") {
        const status = await backend.uploadStatus(deviceView, uploadId);
        if (!status) throw new HttpError(404, "That upload is no longer available. Choose the file again.");
        sendJson(response, 200, status);
        return;
      }
      if (method === "PATCH" && backend.appendUpload) {
        const offset = uploadOffset(request);
        const bytes = await readUploadChunk(request);
        const result = await backend.appendUpload(deviceView, uploadId, offset, bytes);
        if (!result.ok) {
          if (result.reason === "offset") {
            sendJson(response, 409, { error: "Resume from the Mac's offset.", offset: result.offset ?? 0 });
            return;
          }
          if (result.reason === "complete") throw new HttpError(409, "The file is already complete.");
          if (result.reason === "tooLarge") throw new HttpError(413, "The chunk is too large or past the end of the file.");
          throw new HttpError(404, "That upload is no longer available. Choose the file again.");
        }
        sendJson(response, 200, { offset: result.offset, complete: result.complete });
        return;
      }
      if (method === "DELETE" && backend.abortUpload) {
        await backend.abortUpload(deviceView, uploadId);
        sendJson(response, 200, { ok: true });
        return;
      }
      throw new HttpError(405, "Method not allowed.");
    }
    if (isPhoneRoute && backend.phoneRoutes) {
      const routes = backend.phoneRoutes;
      const gone = new AbortController();
      // The request's own "close" fires once its body is read; only the connection ending early cancels the work.
      response.on("close", () => {
        if (!response.writableFinished) gone.abort();
      });
      const reply = await routes.handle({
        method,
        path,
        url,
        device,
        signal: AbortSignal.any([gone.signal, shutdown.signal, backend.deviceSignal(device.id)]),
        readBody: (maxBytes, types) => readRawBody(request, maxBytes, types),
        readJson: () => readJsonBody(request),
      });
      if (!reply) throw new HttpError(404, "Not found.");
      sendReply(response, reply);
      return;
    }
    if (isBrowserTabsPath) {
      if (!backend.browserTabs) throw new HttpError(404, "Browser tabs are not available on this Mac.");
      const scopes = deviceScopes(device.scopes);
      await handleBrowserTabsRoute({
        backend: backend.browserTabs,
        device: { id: device.id },
        canRead: hasScope(scopes, "orchestration:read"),
        canOperate: hasScope(scopes, "orchestration:operate"),
        method,
        path,
        readBody: () => readJsonBody(request),
        fail: (status, message) => {
          throw new HttpError(status, message);
        },
        json: (status, body) => sendJson(response, status, body),
        png: (bytes) => send(response, 200, Buffer.from(bytes), "image/png"),
      });
      return;
    }
    const abort = new AbortController();
    const onGone = () => abort.abort();
    const revoked = backend.deviceSignal(device.id);
    request.on("close", onGone);
    shutdown.signal.addEventListener("abort", onGone, { once: true });
    revoked.addEventListener("abort", onGone, { once: true });
    const stillPaired = () => {
      if (revoked.aborted) throw new HttpError(401, "This device is not paired. Pair it again.");
    };
    try {
      if (path === "resources" && method === "GET" && backend.peerResources) {
        sendJson(response, 200, backend.peerResources());
        return;
      }
      if (path === "peer/threads" && method === "GET") {
        sendJson(response, 200, backend.peerReadOnlyThreads?.() ?? { threads: [], truncated: false });
        return;
      }
      if (path === "peer/links" && method === "GET") {
        if (!backend.peerOutgoingLinks) {
          sendJson(response, 200, { links: [] });
          return;
        }
        const outgoing = backend.peerOutgoingLinks();
        if (!outgoing.ok) {
          sendJson(response, 403, { error: outgoing.message, outcome: "refused", deniedCode: outgoing.deniedCode });
          return;
        }
        sendJson(response, 200, { links: outgoing.links });
        return;
      }
      if (path === "peer/pairing-broker" && method === "POST") {
        const parsed = transitivePairingBrokerRequestSchema.safeParse(await readJsonBody(request));
        if (!parsed.success) throw new HttpError(400, "That transitive pairing request is not valid.");
        stillPaired();
        if (!backend.brokerTransitivePairing) throw new HttpError(404, "Not found.");
        const brokered = await backend.brokerTransitivePairing(parsed.data, device);
        if (!brokered.ok) {
          sendJson(response, 403, { error: brokered.message, outcome: "refused", deniedCode: brokered.deniedCode });
          return;
        }
        sendJson(response, 200, brokered.response);
        return;
      }
      if (path === "usage" && method === "GET" && backend.peerUsage) {
        sendJson(response, 200, await backend.peerUsage());
        return;
      }
      if (path === "source-control/status" && method === "GET" && backend.peerSourceControlStatus) {
        const status = await backend.peerSourceControlStatus(deviceView);
        if ("deniedCode" in status) {
          sendJson(response, 403, { error: status.message, outcome: "refused", deniedCode: status.deniedCode });
          return;
        }
        sendJson(response, 200, status);
        return;
      }
      if (path === "source-control" && method === "POST") {
        const parsed = sourceControlRequestSchema.safeParse(await readJsonBody(request));
        if (!parsed.success) throw new HttpError(400, "That source-control request is not valid.");
        needScope(requiredSourceControlScope(parsed.data.op));
        stillPaired();
        if (!backend.peerSourceControl) throw new HttpError(404, "Not found.");
        const answer = await backend.peerSourceControl(parsed.data, deviceView);
        if (answer.deniedCode) {
          sendJson(response, 403, { error: answer.message ?? "Forbidden.", outcome: "refused", deniedCode: answer.deniedCode });
          return;
        }
        sendJson(response, 200, answer);
        return;
      }
      if (path === "limits" && method === "GET" && backend.limits) {
        // Read-only: what the Mac already holds, never a call to a provider. `refresh=1` asks the windows to re-read it.
        if (url.searchParams.get("refresh") === "1") {
          const before = backend.limits.get().version;
          backend.refreshLimits?.();
          await backend.limits.wait(before, LIMITS_REFRESH_WAIT_MS, abort.signal);
        } else {
          await backend.limits.wait(parseAfter(url), LONG_POLL_MS, abort.signal);
        }
        stillPaired();
        const { version, value } = backend.limits.get();
        sendJson(response, 200, { version, providers: value });
        return;
      }
      if (path === "start-options" && method === "GET") {
        sendJson(response, 200, await backend.startOptions());
        return;
      }
      if (path === "tasks" && method === "POST") {
        const parsed = remoteControlStartRequestSchema.safeParse(await readJsonBody(request));
        if (!parsed.success) throw new HttpError(400, "That task cannot be started from here.");
        // The device may have been revoked while the body arrived.
        stillPaired();
        const answer = await backend.startTask(parsed.data, deviceView);
        if (answer.kind === "unpaired") throw new HttpError(401, "This device is not paired. Pair it again.");
        if (answer.kind === "limited") throw new HttpError(429, answer.message);
        const { kind: _kind, ...result } = answer;
        sendJson(response, 200, result);
        return;
      }
      if (path.startsWith("browser/") && backend.browser) {
        const channel = backend.browser;
        if (path === "browser/events" && method === "GET") {
          const queue = channel.queueOf(device.id);
          await queue.wait(parseAfter(url), LONG_POLL_MS, abort.signal);
          stillPaired();
          const { version, value } = queue.get();
          sendJson(response, 200, { version, events: value });
          return;
        }
        const picker = /^browser\/pickers\/([0-9a-f-]{36})$/u.exec(path);
        if (picker?.[1] && method === "POST") {
          const body = (await readJsonBody(request, BROWSER_BODY_BYTES)) as { files?: unknown };
          const files = Array.isArray(body.files) ? (body.files as Array<{ name: string; mimeType: string; base64: string }>).filter((file) => typeof file?.name === "string" && typeof file.base64 === "string").map((file) => ({ name: file.name.slice(0, 255), mimeType: String(file.mimeType ?? "application/octet-stream").slice(0, 100), base64: file.base64 })) : null;
          stillPaired();
          if (!(await channel.answerPicker(device.id, picker[1], files))) throw new HttpError(404, "That file request is not open.");
          sendJson(response, 200, { outcome: "done" });
          return;
        }
        const download = /^browser\/downloads\/([0-9a-f-]{36})$/u.exec(path);
        if (download?.[1] && method === "GET") {
          const taken = await channel.takeDownload(device.id, download[1]);
          if (!taken) throw new HttpError(404, "That download is no longer available on your Mac.");
          stillPaired();
          if (response.headersSent) return;
          response.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "application/octet-stream", "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(taken.name)}`, "Cache-Control": "no-store" });
          response.end(Buffer.from(taken.bytes));
          return;
        }
        if (download?.[1] && method === "DELETE") {
          if (!(await channel.declineDownload(device.id, download[1]))) throw new HttpError(404, "That download is no longer available on your Mac.");
          sendJson(response, 200, { outcome: "done" });
          return;
        }
        throw new HttpError(404, "Not found.");
      }
      if (path === "pull-requests" && method === "GET" && backend.listPullRequests) {
        sendJson(response, 200, { pullRequests: await backend.listPullRequests(deviceView) });
        return;
      }
      const pullRequestMatch = /^pull-requests\/([0-9A-Za-z._:~-]{1,160})$/u.exec(path);
      if (pullRequestMatch?.[1] && method === "GET" && backend.readPullRequest) {
        const detail = await backend.readPullRequest(pullRequestMatch[1], deviceView);
        if (!detail) throw new HttpError(404, "That pull request is not available on your Mac.");
        sendJson(response, 200, detail);
        return;
      }
      if (path === "artifacts" && method === "GET" && backend.listArtifacts) {
        sendJson(response, 200, { artifacts: backend.listArtifacts(deviceView) });
        return;
      }
      const artifactMatch = /^artifacts\/([0-9A-Za-z-]{1,64})(\/suggestions)?$/u.exec(path);
      if (artifactMatch?.[1] && backend.readArtifact && backend.suggestArtifact) {
        const shareId = artifactMatch[1];
        if (artifactMatch[2] && method === "POST") {
          const parsed = remoteArtifactSuggestionRequestSchema.safeParse(await readJsonBody(request));
          if (!parsed.success) throw new HttpError(400, "That suggestion is not valid.");
          // The device may have been revoked while the body arrived.
          stillPaired();
          const answer = backend.suggestArtifact(shareId, parsed.data, deviceView);
          if (answer.kind === "notShared") throw new HttpError(404, "Not shared.");
          if (answer.kind === "viewOnly") throw new HttpError(403, "This artifact is shared for viewing only.");
          if (answer.kind === "conflict") throw new HttpError(409, "The artifact changed on your Mac. Reload it before suggesting a change.");
          if (answer.kind === "limited") throw new HttpError(429, "Wait for your Mac to answer your earlier suggestions.");
          sendJson(response, 200, { outcome: "pending", suggestionId: answer.suggestionId });
          return;
        }
        if (!artifactMatch[2] && method === "GET") {
          const answer = await backend.readArtifact(shareId, deviceView);
          stillPaired();
          if (answer.kind === "notShared") throw new HttpError(404, "Not shared.");
          if (answer.kind === "unavailable") throw new HttpError(404, answer.message);
          sendJson(response, 200, answer.body);
          return;
        }
        throw new HttpError(405, "Method not allowed.");
      }
      if (path === "tasks" && method === "GET") {
        await backend.tasks.wait(parseAfter(url), LONG_POLL_MS, abort.signal);
        stillPaired();
        const { version, value } = backend.tasks.get();
        sendJson(response, 200, { version, tasks: value });
        return;
      }
      const match = /^tasks\/([^/]{1,512})(\/actions)?$/u.exec(path);
      if (!match?.[1]) throw new HttpError(404, "Not found.");
      let taskId: string;
      try {
        taskId = decodeURIComponent(match[1]);
      } catch {
        throw new HttpError(404, "Not found.");
      }
      if (match[2] && method === "POST") {
        const parsed = remoteControlActionRequestSchema.safeParse(await readJsonBody(request));
        if (!parsed.success) throw new HttpError(400, "That action is not valid.");
        // The device may have been revoked while the body arrived.
        stillPaired();
        sendJson(response, 200, await backend.act(taskId, parsed.data, deviceView));
        return;
      }
      if (!match[2] && method === "GET") {
        const watched = backend.watchTask(taskId);
        if (!watched) throw new HttpError(404, "This task is not open on your Mac.");
        const after = parseAfter(url);
        const last = url.searchParams.get("answerQuestions");
        const access = last === "0" || last === "1" ? backend.answerAccess?.(device.id) : undefined;
        const revision = url.searchParams.get("answerAccessVersion");
        if (!access || (access.enabled === (last === "1") && (revision === null || revision === String(access.version)))) {
          const signal = access ? AbortSignal.any([abort.signal, access.changed]) : abort.signal;
          await watched.wait(after, LONG_POLL_MS, signal);
        }
        stillPaired();
        const { version, value } = watched.get();
        const current = access && backend.answerAccess?.(device.id);
        sendJson(response, 200, { version, ...value, ...(current ? { answerQuestions: current.enabled, answerAccessVersion: current.version } : {}) });
        return;
      }
      throw new HttpError(405, "Method not allowed.");
    } finally {
      request.off("close", onGone);
      shutdown.signal.removeEventListener("abort", onGone);
      revoked.removeEventListener("abort", onGone);
    }

  };

  const handle = async (request: IncomingMessage, response: ServerResponse) => {
    const source = request.socket.remoteAddress ?? "unknown";
    if (!limiter.allowRequest(source, backend.now())) {
      sendJson(response, 429, { error: "Too many requests. Slow down." });
      return;
    }
    const headers = checkRemoteControlRequestHeaders({
      expectedHost,
      extraHosts: resolvedExtraHosts(),
      host: request.headers.host,
      origin: request.headers.origin,
      secFetchSite: request.headers["sec-fetch-site"] as string | undefined,
      method: request.method,
      path: (request.url ?? "/").split(/[?#]/u, 1)[0],
      secFetchMode: request.headers["sec-fetch-mode"] as string | undefined,
      secFetchDest: request.headers["sec-fetch-dest"] as string | undefined,
    });
    if (!headers.ok) {
      sendJson(response, headers.status, { error: headers.status === 421 ? "Wrong host." : "Forbidden." });
      return;
    }
    // A request target that is not a valid URL (for example `http://[`) is refused here; parsing
    // it must not reject the handler, which would leave the connection without an answer.
    let url: URL;
    try {
      url = new URL(request.url ?? "/", `https://${expectedHost}`);
    } catch {
      sendJson(response, 400, { error: "Bad request." });
      return;
    }
    try {
      // OAuth metadata, /oauth/* and /mcp (row 3060), after the rate, Host and Origin checks above.
      const remoteMcp = backend.remoteMcp?.() ?? null;
      if (remoteMcp && (await remoteMcp.handle(request, response, url, source, expectedHost))) return;
      if (url.pathname === PREVIEW_TUNNEL_ROUTE) {
        sendJson(response, 400, { error: "WebSocket upgrade required." });
        return;
      }
      if (url.pathname.startsWith("/api/v1/")) {
        await handleApi(request, response, url, source);
        return;
      }
      const asset =
        request.method === "GET" && Object.hasOwn(REMOTE_CONTROL_WEB_ASSETS, url.pathname)
          ? REMOTE_CONTROL_WEB_ASSETS[url.pathname]
          : undefined;
      if (!asset) {
        sendJson(response, request.method === "GET" ? 404 : 405, { error: "Not found." });
        return;
      }
      const pageHeaders: Record<string, string> =
        url.pathname === "/"
          ? {
              "Content-Security-Policy": PAGE_CSP,
              // The microphone is allowed for this page's own origin only, and only while dictation exists (row 3157).
              ...(backend.phoneRoutes?.microphoneForPage?.() ? { "Permissions-Policy": "camera=(), microphone=(self), geolocation=()" } : {}),
            }
          : {};
      send(response, 200, asset.body, asset.contentType, pageHeaders);
    } catch (error) {
      if (error instanceof HttpError) {
        sendJson(response, error.status, { error: error.message });
        return;
      }
      options.onError?.(error);
      sendJson(response, 500, { error: "Something went wrong on the Mac." });
    }
  };

  const server: Server = createServer(
    { key: options.privateKeyPem, cert: options.certificatePem, minVersion: "TLSv1.2" },
    (request, response) => void handle(request, response),
  );
  let boundPort: number | undefined;
  server.headersTimeout = 15_000;
  server.requestTimeout = 60_000;
  server.on("connection", (socket: Socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  });
  server.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    if (!backend.previewTunnel) {
      writeHttpUpgradeRejection(socket, 404, "Not found.");
      return;
    }
    void backend.previewTunnel
      .handleUpgrade(request, socket, head, {
        expectedHost,
        extraHosts: resolvedExtraHosts(),
        servedPort: boundPort,
        limiter,
        now: () => backend.now(),
        devices: () => backend.devices(),
        touch: (device) => backend.touch(device),
        deviceSignal: (deviceId) => backend.deviceSignal(deviceId),
        shutdownSignal: shutdown.signal,
      })
      .catch((error: unknown) => {
        options.onError?.(error);
        writeHttpUpgradeRejection(socket, 500, "Something went wrong on the Mac.");
      });
  });
  server.on("tlsClientError", () => {
    // A browser that has not accepted the certificate yet; nothing to do.
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen({ host: options.address, port: options.port, exclusive: true }, () => {
      server.off("error", reject);
      server.on("error", (error) => options.onError?.(error));
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : options.port;
      boundPort = port;
      expectedHost = formatRemoteControlHost(options.address, port);
      resolve({
        port,
        setAllowedHosts: (hosts) => { allowedHosts = hosts.map((host) => host.trim().toLowerCase()).filter(Boolean); },
        setExtraHost: (host) => { extraHost = host && host.trim() ? host.trim().toLowerCase() : null; },
        close: () =>
          new Promise<void>((done) => {
            shutdown.abort();
            backend.tasks.release();
            server.close(() => done());
            for (const socket of sockets) socket.destroy();
            sockets.clear();
          }),
      });
    });
  });
}
