// Tolerant readers for the ACP v1 messages an agent sends to the client (specs/external-agents.md).
// Agents differ in which optional fields they fill; anything malformed is dropped, never trusted.
import type {
  ExternalAgentPlanEntry,
  ExternalAgentSessionNotice,
  ExternalAgentToolCallState,
  ExternalAgentToolContent,
  ExternalAgentToolKind,
  ExternalAgentToolStatus,
  ExternalAgentStopReason,
} from "@orvlet/contracts";
import { parseAcpDepthCapabilities } from "./antigravity-acp-helpers.js";
import {
  isV135TerminalAuthShape,
  parseAcpV135Capabilities,
  parseAcpV135TerminalAuthMethod,
} from "./acp-v135.js";

/**
 * ACP versions Orvlet implements. Initialize offers the newest; an agent answers with the version it
 * speaks (v1 or v2). A v2 agent's richer updates (configuration, compaction, terminal, usage) reach the
 * timeline through the same v1 mapping, so both versions share one code path.
 */
export const ACP_SUPPORTED_VERSIONS = [1, 2] as const;
export const ACP_PROTOCOL_VERSION = ACP_SUPPORTED_VERSIONS[ACP_SUPPORTED_VERSIONS.length - 1]!;

const TOOL_KINDS = new Set<ExternalAgentToolKind>([
  "read",
  "edit",
  "delete",
  "move",
  "search",
  "execute",
  "think",
  "fetch",
  "switch_mode",
  "other",
]);
const TOOL_STATUSES = new Set<ExternalAgentToolStatus>(["pending", "in_progress", "completed", "failed"]);
const STOP_REASONS = new Set<ExternalAgentStopReason>([
  "end_turn",
  "max_tokens",
  "max_turn_requests",
  "refusal",
  "cancelled",
]);

export function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function stringOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

/** Text of an ACP content block; non-text blocks become a short placeholder. */
export function contentBlockText(block: unknown): string {
  const record = asRecord(block);
  switch (record.type) {
    case "text":
      return stringOf(record.text) ?? "";
    case "image":
      return "[image]";
    case "audio":
      return "[audio]";
    case "resource_link": {
      const name = stringOf(record.name) ?? stringOf(record.uri) ?? "resource";
      const uri = stringOf(record.uri);
      return uri ? `[${name}](${uri})` : name;
    }
    case "resource": {
      const resource = asRecord(record.resource);
      return stringOf(resource.text) ?? `[${stringOf(resource.uri) ?? "resource"}]`;
    }
    default:
      return "";
  }
}

const A2UI_MIME_TYPES = new Set(["application/json+a2ui", "application/a2ui+json"]);
/** The largest A2UI resource an agent message may carry into the conversation (specs/a2ui-surfaces.md). */
export const ACP_A2UI_MAX_CHARS = 256 * 1024;

/**
 * Text of an agent message chunk. An embedded A2UI resource (specs/a2ui-surfaces.md) becomes an
 * `a2ui` fence, so the conversation persists it like answer text and the desktop draws the surface;
 * every other block reads as contentBlockText does.
 */
export function agentMessageChunkText(block: unknown): string {
  const record = asRecord(block);
  if (record.type === "resource") {
    const resource = asRecord(record.resource);
    const mimeType = stringOf(resource.mimeType)?.split(";")[0]!.trim().toLowerCase();
    const text = stringOf(resource.text);
    if (mimeType && A2UI_MIME_TYPES.has(mimeType) && text !== undefined) {
      if (text.length > ACP_A2UI_MAX_CHARS) return "\n[A2UI surface omitted: larger than 256 KiB]\n";
      const longest = Math.max(2, ...[...text.matchAll(/`+/gu)].map((match) => match[0].length));
      const fence = "`".repeat(longest + 1);
      return `\n${fence}a2ui\n${text.trim()}\n${fence}\n`;
    }
  }
  return contentBlockText(block);
}

function toolContent(value: unknown): ExternalAgentToolContent[] {
  if (!Array.isArray(value)) return [];
  const content: ExternalAgentToolContent[] = [];
  for (const item of value) {
    const record = asRecord(item);
    if (record.type === "diff" && typeof record.path === "string" && typeof record.newText === "string") {
      content.push({
        type: "diff",
        path: record.path,
        oldText: typeof record.oldText === "string" ? record.oldText : null,
        newText: record.newText,
      });
    } else if (record.type === "content") {
      const text = contentBlockText(record.content);
      if (text) content.push({ type: "text", text });
    } else if (record.type === "terminal") {
      content.push({ type: "text", text: "[terminal output]" });
    }
  }
  return content;
}

function locations(value: unknown): Array<{ path: string; line?: number }> {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (typeof record.path !== "string" || !record.path) return [];
    const line = typeof record.line === "number" && Number.isInteger(record.line) ? record.line : undefined;
    return [{ path: record.path, ...(line !== undefined ? { line } : {}) }];
  });
}

/**
 * Merges a `tool_call` / `tool_call_update` (or the `toolCall` of a permission request) into the
 * known state. Returns null when the message has no usable id.
 */
export function mergeToolCall(
  known: ExternalAgentToolCallState | undefined,
  raw: unknown,
): ExternalAgentToolCallState | null {
  const record = asRecord(raw);
  const id = stringOf(record.toolCallId);
  if (!id) return null;
  const rawKind = stringOf(record.kind)?.trim() || known?.rawKind;
  const kind = TOOL_KINDS.has(record.kind as ExternalAgentToolKind)
    ? (record.kind as ExternalAgentToolKind)
    : undefined;
  const status = TOOL_STATUSES.has(record.status as ExternalAgentToolStatus)
    ? (record.status as ExternalAgentToolStatus)
    : undefined;
  const incomingMeta =
    typeof record._meta === "object" && record._meta !== null && !Array.isArray(record._meta)
      ? (record._meta as Record<string, unknown>)
      : undefined;
  const mergedMeta =
    incomingMeta && known?.meta
      ? { ...known.meta, ...incomingMeta }
      : (incomingMeta ?? known?.meta);
  return {
    id,
    title: stringOf(record.title)?.trim() || known?.title || "Tool call",
    kind: kind ?? known?.kind ?? "other",
    ...(rawKind ? { rawKind } : {}),
    status: status ?? known?.status ?? "pending",
    content: Array.isArray(record.content) ? toolContent(record.content) : (known?.content ?? []),
    locations: Array.isArray(record.locations) ? locations(record.locations) : (known?.locations ?? []),
    ...("rawInput" in record ? { rawInput: record.rawInput } : known && "rawInput" in known ? { rawInput: known.rawInput } : {}),
    ...("rawOutput" in record
      ? { rawOutput: record.rawOutput }
      : known && "rawOutput" in known
        ? { rawOutput: known.rawOutput }
        : {}),
    ...(mergedMeta ? { meta: mergedMeta } : {}),
  };
}

export function planEntries(value: unknown): ExternalAgentPlanEntry[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    const record = asRecord(item);
    if (typeof record.content !== "string") return [];
    const status =
      record.status === "in_progress" || record.status === "completed" ? record.status : "pending";
    const priority = record.priority === "high" || record.priority === "low" ? record.priority : "medium";
    return [{ content: record.content, status, priority }];
  });
}

export function stopReasonOf(value: unknown): ExternalAgentStopReason {
  const reason = asRecord(value).stopReason;
  return STOP_REASONS.has(reason as ExternalAgentStopReason)
    ? (reason as ExternalAgentStopReason)
    : "end_turn";
}

export function promptUsageOf(
  value: unknown,
): { inputTokens?: number; outputTokens?: number; totalTokens?: number } | undefined {
  const usage = asRecord(asRecord(value).usage);
  const pick = (key: string) =>
    typeof usage[key] === "number" && Number.isFinite(usage[key]) ? (usage[key] as number) : undefined;
  const inputTokens = pick("inputTokens");
  const outputTokens = pick("outputTokens");
  const totalTokens = pick("totalTokens");
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

export interface AcpAuthMethod {
  id: string;
  name: string;
  description?: string;
  /** ACP v1.35 terminal auth descriptor fields, present when reported via `AuthMethodTerminal`. */
  type?: "terminal";
  command?: string;
  args?: string[];
  supportsLogout?: boolean;
}

export interface AcpAgentCapabilities {
  authMethods: AcpAuthMethod[];
  /** The agent announced `agentCapabilities.auth.logout` (row 3097 / ACP v1.35 row 3455). */
  canLogout: boolean;
  logoutMethod?: "auth/logout" | "logout";
  /** The agent announced `sessionCapabilities.additionalDirectories` (ACP v1.35 row 3455). */
  supportsAdditionalDirectories: boolean;
  /** The agent negotiated ACP v1.35 structured elicitation responses (row 3455). */
  acpV135Elicitation: boolean;
  /** The agent announced `sessionCapabilities.list` / `.fork` / `.rewind` (row 3101, 3102, WS-2F). */
  canListSessions: boolean;
  canForkSession: boolean;
  canRewindSession: boolean;
  supportsNativeGoals: boolean;
  autoReviewSupported: boolean;
  loadSession: boolean;
  image: boolean;
  protocolVersion: number;
  agentName?: string;
  kiro: boolean;
  steer: boolean;
  kiroCompact: boolean;
}

export function agentCapabilitiesOf(result: unknown): AcpAgentCapabilities {
  const record = asRecord(result);
  const capabilities = asRecord(record.agentCapabilities);
  const prompt = asRecord(capabilities.promptCapabilities);
  const info = asRecord(record.agentInfo);
  const authMethods: AcpAuthMethod[] = [];
  let hasV135AuthMethod = false;
  for (const raw of Array.isArray(record.authMethods) ? record.authMethods : []) {
    if (isV135TerminalAuthShape(raw)) {
      const terminal = parseAcpV135TerminalAuthMethod(raw);
      if (!terminal) continue;
      hasV135AuthMethod = true;
      authMethods.push({
        id: terminal.methodId,
        name: terminal.displayName,
        type: "terminal",
        command: terminal.command,
        args: terminal.args,
        supportsLogout: terminal.supportsLogout,
      });
      continue;
    }
    const method = asRecord(raw);
    const id = stringOf(method.id);
    if (!id) continue;
    const description = stringOf(method.description);
    authMethods.push({ id, name: stringOf(method.name) ?? id, ...(description ? { description } : {}) });
  }
  const sessionCapabilities = asRecord(capabilities.sessionCapabilities);
  const depth = parseAcpDepthCapabilities(capabilities);
  const v135 = parseAcpV135Capabilities(result, hasV135AuthMethod, authMethods);
  const kiro = asRecord(asRecord(capabilities._meta).kiro);
  const methods = Array.isArray(kiro.extensionMethods) ? kiro.extensionMethods.slice(0, 256).filter((m): m is string => typeof m === "string" && m.length <= 256) : [];
  return {
    kiro: Object.keys(kiro).length > 0,
    steer: methods.includes("_session/steer"),
    kiroCompact: methods.includes("_kiro/session/compact"),
    authMethods,
    ...v135,
    canListSessions: "list" in sessionCapabilities && sessionCapabilities.list !== null,
    canForkSession: "fork" in sessionCapabilities && sessionCapabilities.fork !== null,
    canRewindSession: depth.canRewindSession,
    supportsNativeGoals: depth.supportsNativeGoals,
    autoReviewSupported: depth.autoReviewSupported,
    protocolVersion: typeof record.protocolVersion === "number" ? record.protocolVersion : -1,
    loadSession: capabilities.loadSession === true,
    image: prompt.image === true,
    ...(typeof info.name === "string" ? { agentName: info.name } : {}),
  };
}

export interface AcpPermissionOptionRef {
  optionId: string;
  kind: string;
}

export function permissionOptionsOf(params: unknown): AcpPermissionOptionRef[] {
  const options = asRecord(params).options;
  if (!Array.isArray(options)) return [];
  return options.flatMap((option) => {
    const record = asRecord(option);
    return typeof record.optionId === "string" && typeof record.kind === "string"
      ? [{ optionId: record.optionId, kind: record.kind }]
      : [];
  });
}

/** The option Orvlet selects for an answer; never widens the scope of the user's choice. */
export function selectPermissionOption(
  options: readonly AcpPermissionOptionRef[],
  answer: "allow_once" | "allow_always" | "reject",
): AcpPermissionOptionRef | undefined {
  if (answer === "allow_always") return options.find((option) => option.kind === "allow_always");
  if (answer === "allow_once") return options.find((option) => option.kind === "allow_once");
  return (
    options.find((option) => option.kind === "reject_once") ??
    options.find((option) => option.kind === "reject_always")
  );
}

const NOTICE_LEVELS = new Set<ExternalAgentSessionNotice["level"]>(["info", "warning", "error"]);

function noticeLevelOf(value: unknown): ExternalAgentSessionNotice["level"] {
  return typeof value === "string" && NOTICE_LEVELS.has(value as ExternalAgentSessionNotice["level"])
    ? (value as ExternalAgentSessionNotice["level"])
    : "info";
}

/**
 * A session-level notice carried by a `session/update` that is not conversation content
 * (specs/external-agents.md, "Session notices"): a title or mode change, a `session_notice`
 * update, or an `_meta.orvlet.notice` an agent attaches to any update. Anything else is ignored.
 */
export function sessionNoticeOf(update: Record<string, unknown>): ExternalAgentSessionNotice | undefined {
  const meta = asRecord(update._meta);
  const metaNotice = meta.notice ?? asRecord(meta.orvlet).notice;
  const metaRecord = asRecord(metaNotice);
  const metaText =
    typeof metaNotice === "string"
      ? metaNotice
      : typeof metaRecord.text === "string"
        ? metaRecord.text
        : typeof metaRecord.message === "string"
          ? metaRecord.message
          : undefined;
  if (metaText?.trim()) return { level: noticeLevelOf(metaRecord.level), text: metaText.trim() };
  switch (update.sessionUpdate) {
    case "session_notice": {
      const text =
        typeof update.message === "string"
          ? update.message
          : typeof update.text === "string"
            ? update.text
            : contentBlockText(update.content);
      return text.trim() ? { level: noticeLevelOf(update.level), text: text.trim() } : undefined;
    }
    case "session_info_update": {
      const title = stringOf(update.title);
      return title?.trim() ? { level: "info", text: `Session title: ${title.trim()}` } : undefined;
    }
    case "current_mode_update": {
      const mode = stringOf(update.currentModeId);
      return mode ? { level: "info", text: `Agent mode: ${mode}` } : undefined;
    }
    case "config_option_update":
      return { level: "info", text: "The agent updated its session settings." };
    default:
      return undefined;
  }
}
