import type { IChannelServer, IServerChannel } from "@orvlet/rpc";
import {
  ServiceChannels,
  isRemoteWorkspaceIdentity,
  parseRemoteWorkspaceIdentity,
  resolveWorkspaceKey,
} from "@orvlet/shared/server-http-boot";
import { secretsEqual } from "./serverLogin.js";

export const ORVLET_LITE_SESSION_COOKIE_NAME = "orvlet_lite_token";

export type WebRpcTrustProfile = "public-web" | "orvlet-mac-loopback";

const ALWAYS_DENIED_CHANNELS: ReadonlySet<string> = new Set([
  ServiceChannels.Credential,
  ServiceChannels.SecretRequests,
  ServiceChannels.ProviderProvisioningTarget,
]);

/** Remote-workspace RPC channels admitted only for verified OrvletMac loopback sessions. */
export const APPROVED_NATIVE_MAC_REMOTE_CHANNELS: ReadonlySet<string> = new Set([
  ServiceChannels.RemoteFiles,
  ServiceChannels.RunnerHandoff,
  ServiceChannels.SkillSync,
  ServiceChannels.McpSync,
  ServiceChannels.PluginSync,
  ServiceChannels.PromptAttachmentTransfer,
]);

/** Persistent-terminal handoff channel admitted only for verified OrvletMac loopback sessions. */
export const APPROVED_NATIVE_MAC_TERMINAL_CHANNELS: ReadonlySet<string> = new Set([
  ServiceChannels.TerminalHandoffs,
]);

/** Persistent-terminal host management methods restricted to verified OrvletMac loopback sessions. */
export const PERSISTENT_TERMINAL_HOST_METHODS: ReadonlySet<string> = new Set([
  "listBackgroundTerminals",
  "getBackgroundTerminalStatus",
  "endBackgroundTerminals",
  "listAgentPaneRestoreOffers",
  "resolveAgentPaneRestore",
  "hibernateAgentPane",
  "prepareAgentWake",
  "listHibernatedAgents",
  "wakeHibernatedAgent",
]);

/** Task-folder writes on the System service (listed so a reader sees them; isTaskFolderSystemWrite also covers new ones). */
export const TASK_FOLDER_SYSTEM_WRITES = [
  "updateTaskFolderProject", "createTaskFolder", "attachTaskFolderRepository", "restoreTaskFolder",
  "rewindTaskFolder", "removeTaskFolder", "approveTaskFolderLayout", "revokeTaskFolderLayout",
] as const;

const taskWrites: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  [ServiceChannels.OrvletAgent, new Set([
    "saveSavedWorkflowScript", "createAutomation", "updateAutomation", "deleteAutomation",
    "setAutomationEnabled", "restartAutomation", "runAutomationNow",
  ])],
  [ServiceChannels.Environments, new Set([
    "setWorkspaceActions", "saveVerifiedSetup", "startSetupVerification", "createEnvironmentFile",
  ])],
  [ServiceChannels.WorkspaceTasks, new Set(["savePipeline", "deletePipeline", "setShadowChecks"])],
  // Coordinated task folders (specs/multi-folder-projects.md): every write creates, moves or deletes
  // Git worktrees, and an approved custom layout runs project commands.
  [ServiceChannels.System, new Set(TASK_FOLDER_SYSTEM_WRITES)],
]);

/** Task-folder methods of the System service that only read. Every other task-folder method is a write. */
const TASK_FOLDER_SYSTEM_READS: ReadonlySet<string> = new Set(["getTaskFolders"]);

/**
 * Fails closed for task-folder methods added later: a System method whose name mentions a task folder
 * and is not a known read needs task-operation access too.
 */
export function isTaskFolderSystemWrite(method: string): boolean {
  return /TaskFolder/u.test(method) && !TASK_FOLDER_SYSTEM_READS.has(method);
}

export interface OrvletMacLoopbackSessionVerificationInput {
  /** Explicit server-side native-Mac host capability flag (e.g. ORVLET_MAC_NATIVE_HOST=1). */
  nativeMacHostEnabled: boolean;
  /** Bound server listen address; must be exact IPv4 loopback "127.0.0.1". */
  listenHost: string;
  /** Optional bound server port; when provided, Origin and Host must match this exact port. */
  listenPort?: number;
  /** Request Origin header; must be exact "http://127.0.0.1:<port>". */
  origin: string | undefined;
  /** Request Host header; must match exact "127.0.0.1:<port>". */
  host: string | undefined;
  /** Whether the HTTP layer verified the HttpOnly session cookie for this request. */
  hasVerifiedHttpOnlySessionCookie: boolean;
  /** Optional Cookie header for inline constant-time verification when expectedSessionCookieValue is set. */
  cookieHeader?: string;
  /** Optional expected HMAC session cookie value (orvlet_lite_token). */
  expectedSessionCookieValue?: string;
}

export type OrvletMacLoopbackVerificationResult =
  | { readonly admitted: true; readonly profile: "orvlet-mac-loopback"; readonly origin: string }
  | { readonly admitted: false; readonly profile: "public-web"; readonly reason: string };

export interface WebRpcAdmissionOptions {
  /**
   * Per-session trust verification input. When omitted or when any check fails, admission fails
   * closed to the strict "public-web" profile.
   */
  session?: OrvletMacLoopbackSessionVerificationInput;
}

export interface WorkspaceRoutingTarget {
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceKey?: string;
  remoteSessionId?: string;
}

function parseCookieHeader(header: string | undefined): Map<string, string> {
  const cookies = new Map<string, string>();
  if (!header) return cookies;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const value = part.slice(separator + 1).trim();
    if (name) cookies.set(name, value);
  }
  return cookies;
}

function hasAuthorityAtSign(rawUrl: string): boolean {
  const schemeEnd = rawUrl.indexOf("://");
  if (schemeEnd < 0) return false;
  const rest = rawUrl.slice(schemeEnd + 3);
  const authorityEnd = rest.search(/[/?#]/u);
  const authority = authorityEnd >= 0 ? rest.slice(0, authorityEnd) : rest;
  return authority.includes("@");
}

/**
 * Verifies every trust-boundary invariant for an authenticated OrvletMac loopback Local Host session.
 * Any missing or mismatched requirement fails closed to the strict "public-web" profile.
 */
export function verifyOrvletMacLoopbackSession(
  input: OrvletMacLoopbackSessionVerificationInput | undefined,
): OrvletMacLoopbackVerificationResult {
  if (!input || input.nativeMacHostEnabled !== true) {
    return { admitted: false, profile: "public-web", reason: "Native Mac host capability is not enabled." };
  }
  if (input.listenHost.trim() !== "127.0.0.1") {
    return { admitted: false, profile: "public-web", reason: "Listener must be bound to exact 127.0.0.1 loopback." };
  }
  const rawOrigin = input.origin;
  if (
    typeof rawOrigin !== "string" ||
    rawOrigin.length === 0 ||
    rawOrigin !== rawOrigin.trim() ||
    /[\x00-\x1f\x7f\\]/u.test(rawOrigin) ||
    hasAuthorityAtSign(rawOrigin)
  ) {
    return { admitted: false, profile: "public-web", reason: "A valid exact 127.0.0.1 loopback Origin is required." };
  }
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(rawOrigin);
  } catch {
    return { admitted: false, profile: "public-web", reason: "Origin header is malformed." };
  }
  if (
    parsedOrigin.protocol !== "http:" ||
    parsedOrigin.hostname !== "127.0.0.1" ||
    parsedOrigin.username !== "" ||
    parsedOrigin.password !== "" ||
    parsedOrigin.port === "" ||
    parsedOrigin.origin !== rawOrigin
  ) {
    return { admitted: false, profile: "public-web", reason: "Origin must be exact http://127.0.0.1:<port>." };
  }
  const originPort = Number(parsedOrigin.port);
  if (!Number.isInteger(originPort) || originPort < 1 || originPort > 65535) {
    return { admitted: false, profile: "public-web", reason: "Origin port is invalid." };
  }
  if (input.listenPort !== undefined) {
    if (!Number.isInteger(input.listenPort) || input.listenPort !== originPort) {
      return { admitted: false, profile: "public-web", reason: "Origin port does not match the bound loopback port." };
    }
  }
  const normalizedHost = input.host?.trim().toLowerCase();
  if (!normalizedHost || normalizedHost !== parsedOrigin.host.toLowerCase()) {
    return { admitted: false, profile: "public-web", reason: "Host header must match the exact loopback Origin." };
  }
  if (input.hasVerifiedHttpOnlySessionCookie !== true) {
    return { admitted: false, profile: "public-web", reason: "An authenticated HttpOnly session cookie is required." };
  }
  if (input.expectedSessionCookieValue !== undefined) {
    if (!input.expectedSessionCookieValue) {
      return { admitted: false, profile: "public-web", reason: "Expected session cookie value is empty." };
    }
    const presentedCookie = parseCookieHeader(input.cookieHeader).get(ORVLET_LITE_SESSION_COOKIE_NAME);
    if (!secretsEqual(presentedCookie, input.expectedSessionCookieValue)) {
      return { admitted: false, profile: "public-web", reason: "HttpOnly session cookie did not match." };
    }
  }
  return { admitted: true, profile: "orvlet-mac-loopback", origin: parsedOrigin.origin };
}

function readOptionalRoutingString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") {
    throw new Error(`Invalid ${key}: expected a string.`);
  }
  return value.trim();
}

/**
 * Resolves the canonical workspace key (`workspaceIdentity?.trim() || workspacePath`) and enforces
 * strict equal-path remote workspace isolation so two remote hosts sharing a path never merge.
 */
export function resolveCanonicalWebRpcWorkspaceKey(target: WorkspaceRoutingTarget): string {
  const workspacePath = target.workspacePath?.trim() ?? "";
  const workspaceIdentity = target.workspaceIdentity?.trim() ?? "";
  const workspaceKey = target.workspaceKey?.trim() ?? "";
  const remoteSessionId = target.remoteSessionId?.trim() ?? "";

  if (workspaceIdentity.startsWith("remote:") && !parseRemoteWorkspaceIdentity(workspaceIdentity)) {
    throw new Error("Invalid remote workspace identity.");
  }
  if (workspaceKey.startsWith("remote:") && !parseRemoteWorkspaceIdentity(workspaceKey)) {
    throw new Error("Invalid remote workspace identity.");
  }
  if (remoteSessionId) {
    if (workspaceIdentity) {
      if (!isRemoteWorkspaceIdentity(workspaceIdentity)) {
        throw new Error(
          "Remote workspace routing requires a canonical remote workspaceIdentity; a filesystem path alone is not sufficient.",
        );
      }
    } else if (!workspaceKey || !isRemoteWorkspaceIdentity(workspaceKey)) {
      throw new Error(
        "Remote workspace routing requires a canonical remote workspaceIdentity; a filesystem path alone is not sufficient.",
      );
    }
  }
  if (workspaceIdentity && workspaceKey) {
    const canonical = resolveWorkspaceKey({ workspacePath, workspaceIdentity });
    if (workspaceKey !== canonical) {
      throw new Error(
        "Workspace key mismatch: workspaceKey must preserve workspaceIdentity to prevent equal-path collisions.",
      );
    }
  }
  if (workspaceIdentity || workspacePath) {
    return resolveWorkspaceKey({ workspacePath, workspaceIdentity: workspaceIdentity || undefined });
  }
  return workspaceKey;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function inspectWorkspaceRoutingRecord(
  record: Record<string, unknown>,
  profile: WebRpcTrustProfile,
): void {
  const workspacePath = readOptionalRoutingString(record, "workspacePath");
  const workspaceIdentity = readOptionalRoutingString(record, "workspaceIdentity");
  const workspaceKey = readOptionalRoutingString(record, "workspaceKey");
  const remoteSessionId = readOptionalRoutingString(record, "remoteSessionId");

  const hasAnyField =
    workspacePath !== undefined ||
    workspaceIdentity !== undefined ||
    workspaceKey !== undefined ||
    remoteSessionId !== undefined;

  if (hasAnyField) {
    const hasRemoteMarker =
      Boolean(remoteSessionId) ||
      Boolean(workspaceIdentity?.startsWith("remote:")) ||
      Boolean(workspaceKey?.startsWith("remote:"));
    if (profile === "public-web" && hasRemoteMarker) {
      throw new Error("Remote workspace routing requires native Mac Local Host access.");
    }
    resolveCanonicalWebRpcWorkspaceKey({
      workspacePath,
      workspaceIdentity,
      workspaceKey,
      remoteSessionId,
    });
  }
}

function assertWorkspaceRoutingArgs(args: unknown, profile: WebRpcTrustProfile): void {
  const candidates = Array.isArray(args) ? args : args !== undefined ? [args] : [];
  for (const item of candidates) {
    if (!isPlainRecord(item)) continue;
    inspectWorkspaceRoutingRecord(item, profile);
    for (const nestedKey of ["target", "workspace", "scope"] as const) {
      const nested = item[nestedKey];
      if (isPlainRecord(nested)) {
        inspectWorkspaceRoutingRecord(nested, profile);
      }
    }
  }
}

function hasSecretReferenceAnswer(args: unknown): boolean {
  if (!Array.isArray(args) || args.length !== 1) throw new Error("Invalid conversation command arguments.");
  const envelope = args[0]?.envelope;
  const answer = envelope?.payload?.answer;
  return envelope?.type === "resolveInteraction" && answer != null && Object.hasOwn(answer, "secretReferences");
}

/**
 * Whether a person using the web connection counts as present is not yet ruled on by the owner
 * (specs/dec-2026-audit-council-upgrades.md, "The web connection"). Until then the stricter rule
 * applies: every turn and workflow run a public web command starts is a remote-bridge turn (Ask
 * before changes instead of Full access, and the push/merge/tag lock). A verified OrvletMac loopback
 * session is the person at their own Mac and is not stamped. Changing the ruling changes only this block.
 */
const WEB_CONNECTION_TURN_ORIGIN = "remote-bridge" as const;

function withWebConnectionTurnOrigin(args: unknown[], profile: WebRpcTrustProfile): unknown[] {
  if (profile !== "public-web") return args;
  const first = args[0];
  if (!isPlainRecord(first) || !isPlainRecord(first.envelope)) return args;
  // The server sets it, overwriting anything the client sent.
  return [{ ...first, envelope: { ...first.envelope, turnOrigin: WEB_CONNECTION_TURN_ORIGIN } }, ...args.slice(1)];
}

function hasTerminalHandoffLaunch(args: unknown): boolean {
  if (!Array.isArray(args) || args.length === 0) return false;
  const first = args[0];
  return isPlainRecord(first) && first.handoffId !== undefined;
}

/**
 * Wraps replayable web RPC connections with explicit trust-boundary enforcement.
 * - Default ("public-web"): preserves strict restrictions (no credentials/secrets, no task writes,
 *   no remote-workspace channels/routing, and no persistent-terminal host management).
 * - Verified "orvlet-mac-loopback" session: admits approved remote-workspace and persistent-terminal
 *   channels while preserving canonical `workspaceIdentity?.trim() || workspacePath` isolation and
 *   keeping secret/provider/task-write denials intact.
 */
export function webRpcAdmission(
  server: IChannelServer,
  options?: WebRpcAdmissionOptions,
): IChannelServer {
  const verification = verifyOrvletMacLoopbackSession(options?.session);
  const profile: WebRpcTrustProfile = verification.profile;

  return {
    registerChannel(name, channel) {
      if (ALWAYS_DENIED_CHANNELS.has(name)) return;
      if (
        profile === "public-web" &&
        (APPROVED_NATIVE_MAC_REMOTE_CHANNELS.has(name) || APPROVED_NATIVE_MAC_TERMINAL_CHANNELS.has(name))
      ) {
        return;
      }
      const guarded: IServerChannel = {
        listen: (ctx, event, arg) => {
          assertWorkspaceRoutingArgs(arg, profile);
          return channel.listen(ctx, event, arg);
        },
        async call(ctx, method, args, cancellation) {
          if (
            (name === ServiceChannels.OrvletAgent &&
              method === "sendConversationCommandV4" &&
              hasSecretReferenceAnswer(args)) ||
            (name === ServiceChannels.Environments && (method === "setSecret" || method === "deleteSecret"))
          ) {
            throw new Error("This operation requires provider-management access.");
          }
          if (taskWrites.get(name)?.has(method) || (name === ServiceChannels.System && isTaskFolderSystemWrite(method))) {
            throw new Error("This operation requires task-operation access.");
          }
          if (
            profile === "public-web" &&
            name === ServiceChannels.Terminal &&
            (PERSISTENT_TERMINAL_HOST_METHODS.has(method) ||
              (method === "create" && hasTerminalHandoffLaunch(args)))
          ) {
            throw new Error("This operation requires native Mac Local Host access.");
          }
          assertWorkspaceRoutingArgs(args, profile);
          if (name === ServiceChannels.OrvletAgent && method === "sendConversationCommandV4" && Array.isArray(args)) {
            return channel.call(ctx, method, withWebConnectionTurnOrigin(args, profile), cancellation);
          }
          return channel.call(ctx, method, args, cancellation);
        },
      };
      server.registerChannel(name, guarded);
    },
  };
}
