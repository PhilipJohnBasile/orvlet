// Cursor subagent / read-only task child tracking and read-only permission guards
// (row 3109; specs/cursor-local-agent-row3109.md).
import type { ExternalAgentChildState, ExternalAgentToolCallState } from "@orvlet/contracts";
import { isCursorReadOnlyToolKind } from "@orvlet/shared/cursor-local";
import { extractDirectAcpChildUpdates, extractToolCallChildUpdates } from "./acp-subagent.js";
import {
  childStatusOf,
  mergeChildState,
  parseReportedSteps,
  pickExplicitResult,
  pickNativeSessionId,
  pickPrompt,
  pickRole,
  trimmedString,
} from "./acp-subagent-helpers.js";
import { asRecord } from "./acp-wire.js";

const CURSOR_CHILD_TOOL_NAMES = new Set([
  "explore",
  "search_agent",
  "codebase_search_agent",
  "generalpurpose",
  "general_purpose",
  "cursor_subagent",
  "subagent",
  "task",
  "delegate",
]);

const CURSOR_READ_ONLY_CHILD_ROLES = new Set([
  "explore",
  "readonly",
  "read-only",
  "read_only",
  "search",
  "research",
  "reviewer",
  "inspect",
]);

const MUTATING_TOOL_MARKERS = [
  "write",
  "edit",
  "delete",
  "remove",
  "unlink",
  "move",
  "rename",
  "mkdir",
  "shell",
  "bash",
  "terminal",
  "execute",
  "exec",
  "run_command",
  "run command",
  "apply_patch",
  "patch",
  "str_replace",
];

function booleanFlag(record: Record<string, unknown> | undefined, keys: readonly string[]): boolean {
  if (!record) return false;
  return keys.some((key) => record[key] === true);
}

function wireId(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value : undefined;
}

/**
 * Strict fail-closed check for whether a Cursor tool call is read-only.
 * Only `read`, `search`, `think`, and `fetch` tool kinds without mutating rawKind/tool/title
 * indicators are permitted under a read-only boundary.
 */
export function isCursorToolCallReadOnly(toolCall: ExternalAgentToolCallState): boolean {
  if (!isCursorReadOnlyToolKind(toolCall.kind)) return false;
  const input = asRecord(toolCall.rawInput);
  const candidates = [
    toolCall.rawKind,
    trimmedString(input.toolName),
    trimmedString(input.tool),
    trimmedString(toolCall.meta?.toolName),
    trimmedString(toolCall.meta?.kind),
    toolCall.title,
  ]
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .map((value) => value.toLowerCase());

  for (const candidate of candidates) {
    for (const marker of MUTATING_TOOL_MARKERS) {
      if (candidate === marker || candidate.startsWith(`${marker}:`) || candidate.startsWith(`${marker} `) || candidate.includes(`_${marker}`)) {
        return false;
      }
    }
  }
  return true;
}

function isCursorChildToolCall(toolCall: ExternalAgentToolCallState): boolean {
  const normalizedTitle = toolCall.title.trim().toLowerCase();
  if (CURSOR_CHILD_TOOL_NAMES.has(normalizedTitle)) return true;
  for (const name of CURSOR_CHILD_TOOL_NAMES) {
    if (normalizedTitle.startsWith(`${name}:`) || normalizedTitle.startsWith(`${name} `)) return true;
  }
  const input = asRecord(toolCall.rawInput);
  const toolField = (
    trimmedString(input.toolName) ??
    trimmedString(input.tool) ??
    trimmedString(toolCall.meta?.toolName) ??
    ""
  ).toLowerCase();
  if (CURSOR_CHILD_TOOL_NAMES.has(toolField)) return true;
  return booleanFlag(toolCall.meta, ["cursorSubagent", "readOnlyChild", "isSubagent"]);
}

function marksReadOnlyChild(
  input: Record<string, unknown>,
  meta: Record<string, unknown> | undefined,
  role: string | undefined,
): boolean {
  if (booleanFlag(input, ["readonly", "readOnly", "read_only"])) return true;
  if (booleanFlag(meta, ["readonly", "readOnly", "read_only", "readOnlyChild", "childReadOnly"])) return true;
  if (role && CURSOR_READ_ONLY_CHILD_ROLES.has(role.trim().toLowerCase())) return true;
  return false;
}

/**
 * Tracks provider-reported Cursor subagents and enforces read-only child permission boundaries
 * for one Cursor local runtime session.
 */
export class CursorSubagentTracker {
  private readonly knownChildren = new Map<string, ExternalAgentChildState>();
  private readonly readOnlyChildIds = new Set<string>();

  extractFromToolCall(
    toolCall: ExternalAgentToolCallState,
    rawUpdate: Record<string, unknown>,
  ): ExternalAgentChildState[] | null {
    const acpChildren = extractToolCallChildUpdates(toolCall, rawUpdate, this.knownChildren);
    if (acpChildren !== null) {
      this.recordReadOnlyFlags(acpChildren, asRecord(toolCall.rawInput), toolCall.meta);
      return acpChildren;
    }
    if (!isCursorChildToolCall(toolCall)) return null;

    const input = asRecord(toolCall.rawInput);
    const output = asRecord(toolCall.rawOutput);
    const meta = toolCall.meta;
    const role = pickRole(input, meta) ?? (toolCall.title.trim().toLowerCase().includes("explore") ? "explore" : "subagent");
    const nativeSessionId = pickNativeSessionId(input, output, meta);
    const rawChildId =
      wireId(output.agentId) ??
      wireId(output.childId) ??
      wireId(input.childId) ??
      wireId(input.agentId) ??
      nativeSessionId ??
      toolCall.id;
    const status = childStatusOf(output.status, childStatusOf(toolCall.status, "in_progress"));
    const stepsInfo = parseReportedSteps(output.steps ?? input.steps ?? meta?.steps);
    const contentTexts = toolCall.content
      .filter((item): item is { type: "text"; text: string } => item.type === "text")
      .map((item) => item.text);
    const result =
      status === "completed" || status === "failed"
        ? pickExplicitResult(rawUpdate.rawOutput, Array.isArray(rawUpdate.content) ? contentTexts : [])
        : undefined;
    const customTitle = trimmedString(input.description) ?? toolCall.title.trim();

    const merged = mergeChildState(this.knownChildren.get(toolCall.id), {
      id: toolCall.id,
      rawChildId,
      sourceKind: nativeSessionId ? "native_child_session" : "task_tool",
      ...(nativeSessionId ? { nativeSessionId } : {}),
      ...(role ? { role } : {}),
      ...(customTitle ? { title: customTitle } : {}),
      ...(pickPrompt(input, meta) ? { prompt: pickPrompt(input, meta)! } : {}),
      status,
      steps: stepsInfo.steps,
      ...(stepsInfo.truncated ? { stepsTruncated: true } : {}),
      ...(result ? { result } : {}),
    });
    this.knownChildren.set(toolCall.id, merged);
    this.recordReadOnlyFlags([merged], input, meta);
    return [merged];
  }

  extractDirectUpdate(update: Record<string, unknown>): ExternalAgentChildState[] {
    const children = extractDirectAcpChildUpdates(update, this.knownChildren);
    if (children.length > 0) {
      const meta = asRecord(update._meta);
      this.recordReadOnlyFlags(children, update, meta);
    }
    return children;
  }

  /**
   * Returns a human-readable denial reason when a permission request violates either the
   * session's `executionRole: "read-only"` contract or a read-only child's boundary.
   */
  readOnlyDenialReason(input: {
    params: Record<string, unknown>;
    toolCall: ExternalAgentToolCallState;
    executionRole?: "text-only" | "read-only";
  }): string | undefined {
    const { params, toolCall, executionRole } = input;
    const appliesToSession = executionRole === "read-only";
    const appliesToChild = this.isReadOnlyChildPermission(params, toolCall);
    if (!appliesToSession && !appliesToChild) return undefined;
    if (isCursorToolCallReadOnly(toolCall)) return undefined;
    const scope = appliesToSession ? "read-only Cursor session" : "read-only child task";
    return `Blocked by Orvlet ${scope} boundary: "${toolCall.title}" (${toolCall.kind}) is not a read-only tool.`;
  }

  private isReadOnlyChildPermission(
    params: Record<string, unknown>,
    toolCall: ExternalAgentToolCallState,
  ): boolean {
    const paramsMeta = asRecord(params._meta);
    if (booleanFlag(params, ["readonly", "readOnly", "read_only", "readOnlyChild"])) return true;
    if (booleanFlag(paramsMeta, ["readonly", "readOnly", "read_only", "readOnlyChild", "childReadOnly"])) return true;
    if (booleanFlag(toolCall.meta, ["readonly", "readOnly", "read_only", "readOnlyChild", "childReadOnly"])) return true;
    const refs = [
      wireId(params.parentToolCallId),
      wireId(params.childId),
      wireId(params.childSessionId),
      wireId(paramsMeta.parentToolCallId),
      wireId(paramsMeta.childId),
      wireId(paramsMeta.childSessionId),
      wireId(toolCall.meta?.parentToolCallId),
      wireId(toolCall.meta?.childId),
      wireId(toolCall.meta?.childSessionId),
    ].filter((value): value is string => value !== undefined);
    return refs.some((ref) => this.readOnlyChildIds.has(ref));
  }

  private recordReadOnlyFlags(
    children: readonly ExternalAgentChildState[],
    input: Record<string, unknown>,
    meta: Record<string, unknown> | undefined,
  ): void {
    for (const child of children) {
      if (marksReadOnlyChild(input, meta, child.role)) {
        this.readOnlyChildIds.add(child.id);
        this.readOnlyChildIds.add(child.rawChildId);
        if (child.nativeSessionId) this.readOnlyChildIds.add(child.nativeSessionId);
      }
    }
  }
}
