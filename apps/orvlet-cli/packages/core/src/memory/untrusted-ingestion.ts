// Sessions that ingested content they did not author (specs/agent-memory.md, "Untrusted content
// never persists unconfirmed"). A file, shell output, a web page or an MCP result can carry text
// written to look like a memory instruction. After such a result enters a session, a memory write
// of the model needs the user's confirmation, and automatic extraction does not run.
//
// Row 1978: the source is the tool's declared effect (`ToolMetadata.untrustedContent`), not its
// name. A tool called anything at all marks its result when it declares that it reads file or MCP
// content; a tool called `Read` that declares nothing does not. The marker is persisted with the
// tool result, so a restored task and extraction read the same fact. The name lists below are only
// the migration fallback for history written before the marker existed.

import { WEBFETCH_TOOL_NAME } from "../tool/handlers/webfetch-constants.js";

/** Which authority a result came from: local file content or shell output, or an outside source. */
export type UntrustedContentKind = "file" | "outside";

/** The part of a tool's metadata this module needs; structural to keep the memory layer independent. */
export interface UntrustedContentDeclaration {
  untrustedContent?: unknown;
}

/** Legacy names, read only when a persisted result carries no marker. */
const LEGACY_LOCAL_TOOLS: ReadonlySet<string> = new Set(["Read", "Grep", "Bash"]);
const LEGACY_OUTSIDE_TOOLS: ReadonlySet<string> = new Set([WEBFETCH_TOOL_NAME, "WebSearch", "ImageSearch", "js", "ReadMcpResource"]);
const LEGACY_MCP_TOOL_PREFIXES = ["mcp__", "ext__", "mcpapp__"] as const;
const MAX_MARKED_SESSIONS = 10_000;

const markedSessions = new Set<string>();

function parseKind(value: unknown): UntrustedContentKind | undefined {
  return value === "file" || value === "outside" ? value : undefined;
}

/** The declared effect of a tool, or undefined when its result is not untrusted content. */
export function untrustedContentOf(metadata: UntrustedContentDeclaration | undefined): UntrustedContentKind | undefined {
  return parseKind(metadata?.untrustedContent);
}

/** Web and MCP results: nothing the user wrote or the project holds. */
export function isOutsideIngestionKind(kind: UntrustedContentKind | undefined): boolean {
  return kind === "outside";
}

/** Migration only: the name-based classification of history written before the marker. */
export function legacyUntrustedIngestionKind(toolName: string): UntrustedContentKind | undefined {
  if (LEGACY_LOCAL_TOOLS.has(toolName)) return "file";
  if (
    LEGACY_OUTSIDE_TOOLS.has(toolName) ||
    LEGACY_MCP_TOOL_PREFIXES.some((prefix) => toolName.startsWith(prefix))
  ) {
    return "outside";
  }
  return undefined;
}

/** Marks the session when a tool declared that its result carries untrusted content. */
export function markSessionIngestedUntrusted(
  sessionId: string,
  metadata: UntrustedContentDeclaration | UntrustedContentKind | undefined,
): boolean {
  const kind = typeof metadata === "string" ? parseKind(metadata) : untrustedContentOf(metadata);
  if (!kind) return false;
  markedSessions.delete(sessionId);
  markedSessions.add(sessionId);
  while (markedSessions.size > MAX_MARKED_SESSIONS) {
    markedSessions.delete(markedSessions.values().next().value as string);
  }
  return true;
}

export function sessionIngestedUntrusted(sessionId: string | undefined): boolean {
  return sessionId !== undefined && markedSessions.has(sessionId);
}

type HistoryPart = {
  type: string;
  tool?: string;
  metadata?: unknown;
  state?: unknown;
};

function persistedKind(value: unknown): UntrustedContentKind | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  return parseKind((value as { untrustedContent?: unknown }).untrustedContent);
}

/** The persisted declaration on a tool part (completed results) or its legacy name. */
export function historyPartUntrustedContent(part: HistoryPart): UntrustedContentKind | undefined {
  if (part.type !== "tool") return undefined;
  const stateMetadata =
    typeof part.state === "object" && part.state !== null
      ? (part.state as { metadata?: unknown }).metadata
      : undefined;
  return (
    persistedKind(stateMetadata) ??
    persistedKind(part.metadata) ??
    (part.tool ? legacyUntrustedIngestionKind(part.tool) : undefined)
  );
}

/**
 * Durable check for extraction: any tool part of an outside source. File and shell results stay in
 * the window; the extraction agent just never sees them (entriesForMemoryExtraction).
 */
export function messagesIngestedOutsideContent(
  messages: readonly { parts: readonly HistoryPart[] }[],
): boolean {
  return messages.some((message) =>
    message.parts.some((part) => isOutsideIngestionKind(historyPartUntrustedContent(part))),
  );
}

/** Test hook: forget every mark. */
export function resetUntrustedIngestionMarks(): void {
  markedSessions.clear();
}
