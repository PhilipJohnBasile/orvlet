import { openContent } from "./content-cipher.js";
import {
  SESSION_TASK_TYPES,
  SESSION_ENTRY_MODEL_SELECTION,
  SESSION_TITLE_SOURCES,
  parseModelSelectionValue,
  type CollaborationMode,
  type FileDiff,
  type MessageId,
  type MessageInfo,
  type MessagePart,
  type PartId,
  type PermissionRuleset,
  type ProjectId,
  type SessionEntryInfo,
  type SessionId,
  type SessionInfo,
  type SessionRevert,
  type SessionTitleSource,
  type SessionEntryType,
  type SessionOrigin,
  type TodoItem,
  type TraceId,
  type WorkspaceId,
  type SessionTaskType,
} from "@orvlet/contracts";
import { decodeJson } from "./json.js";
import type { MessageRow, PartRow, SessionEntryRow, SessionRow, TodoRow } from "./rows.js";

export function isCollaborationMode(value: unknown): value is CollaborationMode {
  return (
    value === "plan" ||
    value === "build" ||
    value === "edit" ||
    value === "yolo" ||
    value === "auto"
  );
}

function decodeSessionTaskType(value: string | null | undefined): SessionTaskType {
  return SESSION_TASK_TYPES.includes(value as SessionTaskType)
    ? (value as SessionTaskType)
    : "interactive";
}

function decodeSessionTitleSource(value: string | null | undefined): SessionTitleSource {
  return SESSION_TITLE_SOURCES.includes(value as SessionTitleSource)
    ? (value as SessionTitleSource)
    : "first_input";
}

function decodeSessionOrigin(value: string | null | undefined): SessionOrigin {
  return value === "cli" ? "cli" : "app";
}

export function decodeSessionRow(row: SessionRow): SessionInfo {
  return {
    id: row.id as SessionId,
    projectID: row.project_id as ProjectId,
    workspaceID: row.workspace_id ? (row.workspace_id as WorkspaceId) : undefined,
    parentID: row.parent_id ? (row.parent_id as SessionId) : undefined,
    traceID: row.trace_id ? (row.trace_id as TraceId) : undefined,
    origin: decodeSessionOrigin(row.origin),
    taskType: decodeSessionTaskType(row.task_type),
    slug: row.slug,
    directory: row.directory,
    path: row.path ?? undefined,
    title: openContent("session", "title", [row.id], row.title),
    titleSource: decodeSessionTitleSource(row.title_source),
    titleMessageID: row.title_message_id ? (row.title_message_id as MessageId) : undefined,
    version: row.version,
    summaryAdditions: row.summary_additions ?? undefined,
    summaryDeletions: row.summary_deletions ?? undefined,
    summaryFiles: row.summary_files ?? undefined,
    summaryDiffs: decodeJson<FileDiff[]>(row.summary_diffs),
    revert: decodeJson<SessionRevert>(row.revert),
    permission: decodeJson<PermissionRuleset>(row.permission),
    time: {
      created: row.time_created,
      updated: row.time_updated,
      titleUpdated: row.time_title_updated ?? undefined,
      compacting: row.time_compacting ?? undefined,
      archived: row.time_archived ?? undefined,
    },
  };
}

export function decodeMessageRow(row: MessageRow): MessageInfo {
  return {
    ...decodeStoredMessage(JSON.parse(openContent("message", "data", [row.id], row.data)) as unknown),
    id: row.id as MessageId,
    sessionID: row.session_id as SessionId,
  } as MessageInfo;
}

function decodeStoredMessage(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  if (value.role === "user") {
    const { model: _legacyModel, modelSelection: rawSelection, ...message } = value;
    // Migration may remain when identity cannot be determined null; It may also be a lack of fields after rolling back. it is not possible to allow configure defects to block the entire message protocol read.
    // Here only new structures are tested, no execution qualifications are checked, no old quick photos are read, the disc content remains unchanged.
    const modelSelection = parseModelSelectionValue(rawSelection);
    return { ...message, ...(modelSelection ? { modelSelection } : {}) };
  }
  if (value.role === "assistant") {
    const {
      providerID: _legacyProviderId,
      modelID: _legacyModelId,
      variant: _legacyReasoningLevel,
      ...message
    } = value;
    return message;
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function decodePartRow(row: PartRow): MessagePart {
  return {
    ...decodeStoredPart(JSON.parse(openContent("part", "data", [row.id], row.data)) as unknown),
    id: row.id as PartId,
    sessionID: row.session_id as SessionId,
    messageID: row.message_id as MessageId,
  } as MessagePart;
}

function decodeStoredPart(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) return {};
  if (value.type === "timeline" && value.timelineType === "model_change") {
    const {
      fromModel: _oldFrom,
      toModel: _oldTo,
      fromModelSelection,
      toModelSelection,
      ...part
    } = value;
    const fromModel = decodeTimelineSelection(fromModelSelection);
    const toModel = decodeTimelineSelection(toModelSelection);
    return {
      ...part,
      ...(fromModel ? { fromModel } : {}),
      ...(toModel ? { toModel } : {}),
    };
  }
  if (value.type === "subtask") {
    const { model: _oldModel, modelSelection, ...part } = value;
    const model = parseModelSelectionValue(modelSelection);
    return { ...part, ...(model ? { model } : {}) };
  }
  return value;
}

function decodeTimelineSelection(value: unknown) {
  if (!isRecord(value)) return undefined;
  // label Only is Timeline The information is not strict Selection; You cannot delete the legal history of the label.
  const { label, ...rawSelection } = value;
  const selection = parseModelSelectionValue(rawSelection);
  return selection ? { ...selection, ...(typeof label === "string" ? { label } : {}) } : undefined;
}

export function decodeSessionEntryRow(row: SessionEntryRow): SessionEntryInfo {
  const rawData = JSON.parse(openContent("session_entry", "data", [row.id], row.data)) as unknown;
  return {
    id: row.id,
    sessionID: row.session_id as SessionId,
    type: row.type as SessionEntryType | string,
    time: {
      created: row.time_created,
      updated: row.time_updated,
    },
    data:
      row.type === SESSION_ENTRY_MODEL_SELECTION
        ? decodeStoredSessionModelSelection(rawData)
        : rawData,
  };
}

function decodeStoredSessionModelSelection(value: unknown): unknown {
  // The old square fields belong only to the upgrade entrance. new members are even empty/Nor can they borrow old snapshots to supplement them.
  // discharge is completed at the storage limit core/bootstrap/fork Only consumption port The current logic Selection.
  if (!isRecord(value)) return undefined;
  return parseModelSelectionValue(value.modelSelection) ?? value.modelSelection;
}

/** Separates a todo's text from its step facts inside the one sealed content value (specs/plan-step-identity.md). */
const TODO_STEP_FACTS_MARKER = "\u001Eorvlet-step\u001E";

/** The value stored (before sealing) for a todo: its text, then its step id, summary, verification and note when it has any. */
export function encodeTodoContent(todo: TodoItem): string {
  const facts: Record<string, string> = {};
  for (const key of ["id", "summary", "verification", "note"] as const) {
    const value = todo[key];
    if (typeof value === "string" && value.length > 0) facts[key] = value;
  }
  return Object.keys(facts).length === 0 ? todo.content : `${todo.content}${TODO_STEP_FACTS_MARKER}${JSON.stringify(facts)}`;
}

export function decodeTodoRow(row: TodoRow): TodoItem {
  const stored = openContent("todo", "content", [row.session_id, row.position], row.content);
  const at = stored.indexOf(TODO_STEP_FACTS_MARKER);
  let facts: Partial<Pick<TodoItem, "id" | "summary" | "verification" | "note">> = {};
  if (at >= 0) {
    try {
      const parsed = JSON.parse(stored.slice(at + TODO_STEP_FACTS_MARKER.length)) as Record<string, unknown>;
      for (const key of ["id", "summary", "verification", "note"] as const) {
        if (typeof parsed[key] === "string") facts = { ...facts, [key]: parsed[key] as string };
      }
    } catch {
      facts = {};
    }
  }
  return {
    content: at >= 0 ? stored.slice(0, at) : stored,
    status: row.status as TodoItem["status"],
    priority: row.priority as TodoItem["priority"],
    ...facts,
  };
}

export function partCreatedAt(part: MessagePart, fallback: number): number {
  if (part.type === "text" || part.type === "reasoning") return part.time?.start ?? fallback;
  if (part.type === "compaction") return part.time?.start ?? fallback;
  if (part.type === "timeline") return part.time?.start ?? fallback;
  if (part.type === "tool") {
    if (part.state.status === "running") return part.state.time.start;
    if (part.state.status === "completed" || part.state.status === "error") {
      return part.state.time.start;
    }
  }
  if (part.type === "retry") return part.time.created;
  return fallback;
}
