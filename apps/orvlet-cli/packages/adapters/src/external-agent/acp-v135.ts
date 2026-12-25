// Pure ACP v1.35.0 contract bindings for the external-agent ACP client (specs/external-agents.md,
// specs/dec-2026-audit-council-upgrades.md, row 3455). Consumes `@orvlet/shared/dec2026-acp-v135`
// directly; contains no IO, timers, or process state.
import type { ExternalAgentPlanEntry } from "@orvlet/contracts";
import {
  ACP_SCHEMA_VERSION_V135,
  acpAuthLogoutRequestSchema,
  acpAuthMethodTerminalSchema,
  acpElicitationResponseSchema,
  acpPlanUpdateNotificationSchema,
  acpSubagentRecordSchema,
  parseAcpV135AdditionalDirectories,
  type AcpAdditionalDirectoriesRequest,
  type AcpAuthLogoutRequest,
  type AcpAuthMethodTerminal,
  type AcpElicitationResponse,
  type AcpPlanUpdateNotification,
  type AcpSubagentRecord,
} from "@orvlet/shared/dec2026-acp-v135";

export { ACP_SCHEMA_VERSION_V135 };

const CONTROL_CHAR = /\p{Cc}/u;

export interface AcpAdditionalDirectoryInput {
  path: string;
  readOnly?: boolean;
  workspaceIdentity?: string;
}

export interface AcpV135Capabilities {
  canLogout: boolean;
  logoutMethod?: "auth/logout" | "logout";
  supportsAdditionalDirectories: boolean;
  acpV135Elicitation: boolean;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function parseAcpV135Capabilities(
  result: unknown,
  hasV135AuthMethod: boolean,
  authMethods?: readonly { supportsLogout?: boolean }[],
): AcpV135Capabilities {
  const root = recordOf(result);
  const rootMeta = recordOf(root._meta);
  const capabilities = recordOf(root.agentCapabilities);
  const sessionCaps = recordOf(capabilities.sessionCapabilities);
  const meta = recordOf(capabilities._meta);
  const auth = recordOf(capabilities.auth);
  const logout = auth.logout;
  const advertisedLogout = logout !== undefined && logout !== false && logout !== null;
  const logoutRecord = recordOf(logout);
  const v135Schema =
    capabilities.schemaVersion === ACP_SCHEMA_VERSION_V135 ||
    meta.acpSchemaVersion === ACP_SCHEMA_VERSION_V135 ||
    rootMeta.acpSchemaVersion === ACP_SCHEMA_VERSION_V135 ||
    recordOf(rootMeta.orvlet).acpSchemaVersion === ACP_SCHEMA_VERSION_V135;
  const usesV135Logout =
    advertisedLogout &&
    (logoutRecord.method === "auth/logout" ||
      logoutRecord.schemaVersion === ACP_SCHEMA_VERSION_V135 ||
      logoutRecord.v135 === true ||
      v135Schema ||
      root.protocolVersion === 2 ||
      hasV135AuthMethod);
  const canLogout =
    advertisedLogout &&
    (!usesV135Logout ||
      authMethods === undefined ||
      authMethods.some((method) => method.supportsLogout !== false));
  const additional = sessionCaps.additionalDirectories;
  const supportsAdditionalDirectories =
    (additional !== undefined && additional !== false && additional !== null) ||
    capabilities.additionalDirectories === true;
  const elicitation = recordOf(capabilities.elicitation);
  const acpV135Elicitation = v135Schema || elicitation.v135 === true;
  return {
    canLogout,
    ...(canLogout ? { logoutMethod: usesV135Logout ? "auth/logout" : "logout" } : {}),
    supportsAdditionalDirectories,
    acpV135Elicitation,
  };
}

export function parseAcpV135PlanUpdateNotification(
  method: string,
  params: unknown,
): AcpPlanUpdateNotification | null {
  const parsed = acpPlanUpdateNotificationSchema.safeParse({ method, params });
  return parsed.success ? parsed.data : null;
}

export function acpV135PlanEntriesToExternal(
  entries: readonly AcpPlanUpdateNotification["params"]["entries"][number][],
): ExternalAgentPlanEntry[] {
  return entries.map((entry) => {
    const priority = entry.priority ?? "medium";
    switch (entry.status) {
      case "in_progress":
        return { content: entry.title, status: "in_progress", priority };
      case "completed":
        return { content: entry.title, status: "completed", priority };
      case "failed":
        return { content: `[failed] ${entry.title}`, status: "pending", priority };
      case "skipped":
        return { content: `[skipped] ${entry.title}`, status: "pending", priority };
      default:
        return { content: entry.title, status: "pending", priority };
    }
  });
}

export function looksLikeAcpV135SubagentRecord(raw: unknown): boolean {
  const record = recordOf(raw);
  return "subagentId" in record && "parentSessionId" in record;
}

export function parseAcpV135SubagentRecord(
  raw: unknown,
  expectedParentSessionId?: string,
): AcpSubagentRecord | null {
  const parsed = acpSubagentRecordSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (expectedParentSessionId !== undefined && parsed.data.parentSessionId !== expectedParentSessionId) {
    return null;
  }
  return parsed.data;
}

export function isV135TerminalAuthShape(raw: unknown): boolean {
  const record = recordOf(raw);
  return (
    record.type === "terminal" &&
    ("methodId" in record || "displayName" in record || "command" in record)
  );
}

export function parseAcpV135TerminalAuthMethod(raw: unknown): AcpAuthMethodTerminal | null {
  const parsed = acpAuthMethodTerminalSchema.safeParse(raw);
  if (!parsed.success) return null;
  if (
    CONTROL_CHAR.test(parsed.data.methodId) ||
    CONTROL_CHAR.test(parsed.data.displayName) ||
    CONTROL_CHAR.test(parsed.data.command) ||
    parsed.data.args.some((arg) => CONTROL_CHAR.test(arg))
  ) {
    return null;
  }
  return parsed.data;
}

export function buildAcpV135LogoutRequest(input: {
  methodId: string;
  revokeRemoteSession?: boolean;
}): AcpAuthLogoutRequest {
  return acpAuthLogoutRequestSchema.parse({
    method: "auth/logout",
    params: {
      methodId: input.methodId,
      revokeRemoteSession: input.revokeRemoteSession ?? true,
    },
  });
}

export function buildAcpV135ElicitationResponse(input: {
  requestId: string;
  action: "accept" | "decline" | "cancel";
  mode: "form" | "url";
  boundAgentTitle?: string;
  claimedRequesterLabel?: string;
  content?: Record<string, unknown>;
}): AcpElicitationResponse {
  const boundLabel = input.boundAgentTitle?.trim().slice(0, 256);
  const claimed = input.claimedRequesterLabel?.trim();
  const requesterMatches =
    Boolean(boundLabel) && (claimed === undefined || claimed.length === 0 || claimed === boundLabel);
  return acpElicitationResponseSchema.parse({
    requestId: input.requestId,
    action: input.action,
    ...(boundLabel ? { requesterLabel: boundLabel } : {}),
    verifiedRequester: requesterMatches,
    ...(input.mode === "form" && input.action === "accept" && input.content !== undefined
      ? { values: input.content }
      : {}),
  });
}

function normalizeAdditionalDirectories(
  directories: readonly AcpAdditionalDirectoryInput[],
): Array<{ path: string; readOnly: boolean; workspaceIdentity?: string }> {
  return directories.map((entry) => {
    const identity = entry.workspaceIdentity?.trim();
    return {
      path: entry.path,
      readOnly: entry.readOnly ?? true,
      ...(identity ? { workspaceIdentity: identity } : {}),
    };
  });
}

export function parseAcpV135AdditionalDirectoryEntries(
  directories: readonly AcpAdditionalDirectoryInput[],
): AcpAdditionalDirectoriesRequest["additionalDirectories"] {
  return parseAcpV135AdditionalDirectories({
    sessionId: "pending",
    additionalDirectories: normalizeAdditionalDirectories(directories),
  }).additionalDirectories;
}

export function buildAcpV135AdditionalDirectoriesRequest(
  sessionId: string,
  directories: readonly AcpAdditionalDirectoryInput[],
): AcpAdditionalDirectoriesRequest {
  return parseAcpV135AdditionalDirectories({
    sessionId,
    additionalDirectories: normalizeAdditionalDirectories(directories),
  });
}
