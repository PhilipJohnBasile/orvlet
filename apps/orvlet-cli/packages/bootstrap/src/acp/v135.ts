// Pure ACP v1.35.0 contract bindings for the `orvlet acp` server (specs/acp.md,
// specs/dec-2026-audit-council-upgrades.md, row 3455). Consumes `@orvlet/shared/dec2026-acp-v135`
// directly; preserves runtime ownership, truthful capabilities, and workspace identity boundaries.
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import {
  ACP_SCHEMA_VERSION_V135,
  acpAdditionalDirectoriesRequestSchema,
  acpPlanEntryStatusSchema,
  acpSubagentRecordSchema,
  parseAcpV135PlanUpdate,
  type AcpPlanUpdateNotification,
  type AcpSubagentRecord,
} from "@orvlet/shared/dec2026-acp-v135";
import { z } from "zod";

export { ACP_SCHEMA_VERSION_V135 };

const MAX_PLAN_ENTRIES = 100;
const CONTROL_CHAR = /\p{Cc}/u;

/** Parses optional `_meta.orvlet.workspaceIdentity` (or `_meta.workspaceIdentity`) on session open requests. */
export function parseAcpSessionWorkspaceIdentity(
  meta: Record<string, unknown> | null | undefined,
): { ok: true; value?: string } | { ok: false; message: string } {
  const orvlet = meta?.orvlet;
  if (orvlet !== undefined && orvlet !== null && (typeof orvlet !== "object" || Array.isArray(orvlet))) {
    return { ok: false, message: "_meta.orvlet must be an object." };
  }
  const orvletRecord = orvlet && typeof orvlet === "object" ? (orvlet as Record<string, unknown>) : undefined;
  const raw =
    orvletRecord?.workspaceIdentity !== undefined ? orvletRecord.workspaceIdentity : meta?.workspaceIdentity;
  if (raw === undefined || raw === null) return { ok: true };
  if (typeof raw !== "string") return { ok: false, message: "workspaceIdentity must be a non-empty string." };
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || CONTROL_CHAR.test(trimmed)) {
    return { ok: false, message: "workspaceIdentity must be 1 to 2048 characters without control characters." };
  }
  return { ok: true, value: trimmed };
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export interface AcpSubagentTaskLike {
  kind: string;
  taskId: string;
  childSessionId?: string;
  subagentType?: string;
  status: string;
}

/**
 * Validates both legacy string paths and ACP v1.35 structured directory descriptors on
 * `session/new`, `session/load`, and `session/resume`, while preserving `~/.orvlet/cli/project-folders.json`
 * as the single owner by rejecting any non-empty client-supplied list with `-32602`.
 */
export function acpUnsupportedAdditionalDirectoriesSchema(absolutePath: z.ZodType<string>) {
  const v135Entry = acpAdditionalDirectoriesRequestSchema.shape.additionalDirectories.element;
  return z
    .array(z.union([absolutePath, v135Entry]))
    .max(0, { message: "additional workspace roots are not supported" });
}

export function buildAcpV135PlanUpdateNotification(
  sessionId: string,
  revision: number,
  input: unknown,
): AcpPlanUpdateNotification | null {
  const todos = asRecord(input).todos;
  if (!Array.isArray(todos)) return null;
  const entries: AcpPlanUpdateNotification["params"]["entries"] = [];
  for (let index = 0; index < todos.length && entries.length < MAX_PLAN_ENTRIES; index += 1) {
    const item = asRecord(todos[index]);
    if (typeof item.content !== "string") continue;
    const title = item.content.trim().slice(0, 500);
    if (!title) continue;
    const rawId = typeof item.id === "string" ? item.id.trim().slice(0, 128) : "";
    const id = rawId || `plan-${index + 1}`;
    const parsedStatus = acpPlanEntryStatusSchema.safeParse(item.status);
    const status = parsedStatus.success ? parsedStatus.data : "pending";
    const priority =
      item.priority === "low" || item.priority === "medium" || item.priority === "high"
        ? item.priority
        : undefined;
    entries.push({ id, title, status, ...(priority ? { priority } : {}) });
  }
  try {
    return parseAcpV135PlanUpdate({
      method: "session/plan_update",
      params: { sessionId, revision, entries },
    });
  } catch {
    return null;
  }
}

export interface AcpSubagentContext {
  parentSessionId: string;
  workingDirectory: string;
  workspaceIdentity?: string;
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function validateSubagentRecord(
  subagentId: string | undefined,
  role: string,
  status: AcpSubagentRecord["status"],
  context: AcpSubagentContext,
): AcpSubagentRecord | null {
  if (!subagentId) return null;
  const workspaceIdentity = context.workspaceIdentity?.trim() || context.workingDirectory;
  const parsed = acpSubagentRecordSchema.safeParse({
    subagentId: subagentId.slice(0, 256),
    parentSessionId: context.parentSessionId,
    role: role.slice(0, 120),
    status,
    workspacePath: context.workingDirectory,
    ...(workspaceIdentity ? { workspaceIdentity: workspaceIdentity.slice(0, 2048) } : {}),
  });
  return parsed.success ? parsed.data : null;
}

export function buildAcpV135SubagentRecordFromEvent(
  event: SessionEvent,
  context: AcpSubagentContext,
): AcpSubagentRecord | null {
  if (
    event.type !== SessionEventType.SubagentSpawned &&
    event.type !== SessionEventType.SubagentStopped
  ) {
    return null;
  }
  const payload = asRecord(event.payload);
  const subagentId = nonEmptyString(payload.childSessionId) ?? nonEmptyString(payload.agentId);
  const role = nonEmptyString(payload.agentType) ?? "subagent";
  let status: AcpSubagentRecord["status"];
  if (event.type === SessionEventType.SubagentSpawned) {
    status = payload.status === "waiting" ? "waiting" : "running";
  } else if (payload.status === "completed" || payload.status === "success") {
    status = "completed";
  } else if (
    payload.status === "cancelled" ||
    payload.status === "canceled" ||
    payload.status === "stopped" ||
    payload.status === "killed"
  ) {
    status = "cancelled";
  } else {
    status = "failed";
  }
  const eventWorkspaceIdentity = nonEmptyString(payload.workspaceIdentity);
  return validateSubagentRecord(subagentId, role, status, {
    ...context,
    ...(eventWorkspaceIdentity ? { workspaceIdentity: eventWorkspaceIdentity } : {}),
  });
}

export function buildAcpV135SubagentRecordFromTask(
  task: AcpSubagentTaskLike,
  context: AcpSubagentContext,
): AcpSubagentRecord | null {
  if (task.kind !== "subagent") return null;
  const subagentId = nonEmptyString(task.childSessionId) ?? nonEmptyString(task.taskId);
  const role = nonEmptyString(task.subagentType) ?? "subagent";
  let status: AcpSubagentRecord["status"];
  switch (task.status) {
    case "running":
      status = "running";
      break;
    case "waiting":
    case "blocked":
      status = "waiting";
      break;
    case "completed":
      status = "completed";
      break;
    case "cancelled":
    case "canceled":
    case "stopped":
    case "killed":
      status = "cancelled";
      break;
    default:
      status = "failed";
      break;
  }
  return validateSubagentRecord(subagentId, role, status, context);
}
