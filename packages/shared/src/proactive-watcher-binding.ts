// Workspace/room origin binding, idempotency keys, schemas, and approval validation for proactive
// watcher pending actions (specs/proactive-watcher.md, row 1757).
import { z } from "zod";
import { accountIdSchema, emailAddressSchema } from "./account-connectors/accounts.js";
import { isRemoteWorkspaceIdentity } from "./remote-workspace-identity.js";

export const PROACTIVE_WATCHER_SUMMARY_MAX_CHARS = 500;
export const PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS = 1_000;
export const PROACTIVE_WATCHER_ANSWERED_ACTIONS_MAX = 500;

export const PROACTIVE_WATCHER_ACTION_KINDS = ["send", "pay", "sign", "delete"] as const;
export type ProactiveWatcherActionKind = (typeof PROACTIVE_WATCHER_ACTION_KINDS)[number];

export const PROACTIVE_WATCHER_DISPATCH_STATES = ["in_flight", "uncertain"] as const;
export type ProactiveWatcherDispatchState = (typeof PROACTIVE_WATCHER_DISPATCH_STATES)[number];

export interface ProactiveWatcherActionOrigin {
  /** `workspaceIdentity?.trim() || workspacePath.trim()` when the action was proposed. */
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  roomId: string;
}

export interface ProactiveWatcherActionDispatch {
  state: ProactiveWatcherDispatchState;
  idempotencyKey: string;
  startedAt: number;
  updatedAt: number;
  ownerPid?: number;
  ownerToken?: string;
  error?: string;
}

export type ProactiveWatcherActionTarget =
  | { type: "room"; roomId?: string }
  | {
      type: "account_mail";
      accountId: string;
      accountLabel: string;
      accountIdentity?: string;
      accountRevision?: string;
      to: string[];
      cc?: string[];
      subject: string;
      body: string;
    }
  | {
      type: "account_slack";
      accountId: string;
      accountLabel: string;
      accountIdentity?: string;
      accountRevision?: string;
      channel: string;
      channelLabel: string;
      text: string;
    };

export interface ProactiveWatcherRoom {
  workspacePath: string;
  workspaceIdentity?: string;
  roomId: string;
}

export interface ProactiveWatcherPendingAction {
  id: string;
  itemId: string;
  kind: ProactiveWatcherActionKind;
  /** The exact sentence the user approves; shown verbatim in the brief. */
  summary: string;
  /** The exact message body an approved `send` posts. Never executed by a check. */
  body?: string;
  /** Originating local workspace and Work chat room bound when the action was recorded. */
  origin?: ProactiveWatcherActionOrigin;
  /** Exact destination and payload for an approved `send`; absent posts to the Work chat room. */
  target?: ProactiveWatcherActionTarget;
  /** Persisted before dispatch so crashes, lost responses or save failures never blindly resend. */
  dispatch?: ProactiveWatcherActionDispatch;
  createdAt: number;
}

export interface ProactiveWatcherPendingBrief {
  localDate: string;
  room: ProactiveWatcherRoom;
  idempotencyKey: string;
  text: string;
  itemIds: string[];
  actions: ProactiveWatcherPendingAction[];
  evaluatedAt: number;
}

export interface ProactiveWatcherFile {
  version: 1;
  enabled: boolean;
  intervalHours: number;
  morningHour: number;
  topics: string[];
  disabledSources?: string[];
  room: ProactiveWatcherRoom | null;
  lastCheckAt?: number;
  lastBriefDate?: string;
  seenItemIds: string[];
  answeredActionIds?: string[];
  pendingBrief?: ProactiveWatcherPendingBrief;
  pendingActions: ProactiveWatcherPendingAction[];
  createdAt: number;
  updatedAt: number;
}

export interface ProactiveWatcherSourceItem {
  id: string;
  source: string;
  title: string;
  summary?: string;
  occurredAt: number;
  needsAttention: boolean;
  priority: number;
  topics?: string[];
  action?: {
    kind: ProactiveWatcherActionKind;
    summary: string;
    body?: string;
    target?: ProactiveWatcherActionTarget;
  };
}

const singleLine = (value: string) => !/[\r\n\u0000]/u.test(value);
const noControl = (value: string) => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
const accountRevisionSchema = z.string().regex(/^rev_[a-f0-9]{16,64}$/u);

export const proactiveWatcherRoomSchema = z
  .object({
    workspacePath: z.string().trim().min(1).max(4_096),
    workspaceIdentity: z.string().trim().min(1).max(4_096).optional(),
    roomId: z.string().trim().min(1).max(200),
  })
  .strict();

export const proactiveWatcherActionOriginSchema: z.ZodType<ProactiveWatcherActionOrigin> = z
  .object({
    workspaceKey: z.string().trim().min(1).max(4_096),
    workspacePath: z.string().trim().min(1).max(4_096),
    workspaceIdentity: z.string().trim().min(1).max(4_096).optional(),
    roomId: z.string().trim().min(1).max(200),
  })
  .strict();

export const proactiveWatcherActionDispatchSchema: z.ZodType<ProactiveWatcherActionDispatch> = z
  .object({
    state: z.enum(PROACTIVE_WATCHER_DISPATCH_STATES),
    idempotencyKey: z.string().trim().min(1).max(200).refine(singleLine),
    startedAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    ownerPid: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    ownerToken: z.string().trim().min(1).max(120).refine(singleLine).optional(),
    error: z
      .string()
      .trim()
      .min(1)
      .max(PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS)
      .refine((value) => singleLine(value) && noControl(value))
      .optional(),
  })
  .strict();

export const proactiveWatcherActionTargetSchema: z.ZodType<ProactiveWatcherActionTarget> = z.discriminatedUnion("type", [
  z.object({ type: z.literal("room"), roomId: z.string().trim().min(1).max(200).optional() }).strict(),
  z
    .object({
      type: z.literal("account_mail"),
      accountId: accountIdSchema,
      accountLabel: z.string().trim().min(1).max(60).refine(singleLine),
      accountIdentity: z.string().trim().min(1).max(320).refine(singleLine).optional(),
      accountRevision: accountRevisionSchema.optional(),
      to: z.array(emailAddressSchema).min(1).max(20),
      cc: z.array(emailAddressSchema).max(20).optional(),
      subject: z.string().trim().min(1).max(300).refine(singleLine),
      body: z.string().trim().min(1).max(4_000).refine(noControl),
    })
    .strict(),
  z
    .object({
      type: z.literal("account_slack"),
      accountId: accountIdSchema,
      accountLabel: z.string().trim().min(1).max(60).refine(singleLine),
      accountIdentity: z.string().trim().min(1).max(320).refine(singleLine).optional(),
      accountRevision: accountRevisionSchema.optional(),
      channel: z.string().trim().toUpperCase().regex(/^C[A-Z0-9]{8,24}$/u),
      channelLabel: z.string().trim().min(1).max(80).refine(singleLine),
      text: z.string().trim().min(1).max(4_000).refine(noControl),
    })
    .strict(),
]);

export const proactiveWatcherPendingActionSchema = z
  .object({
    id: z.string().regex(/^act_[a-z0-9_]{1,32}$/u),
    itemId: z.string().min(1).max(500),
    kind: z.enum(PROACTIVE_WATCHER_ACTION_KINDS),
    summary: z.string().trim().min(1).max(PROACTIVE_WATCHER_SUMMARY_MAX_CHARS),
    body: z.string().trim().min(1).max(4_000).optional(),
    origin: proactiveWatcherActionOriginSchema.optional(),
    target: proactiveWatcherActionTargetSchema.optional(),
    dispatch: proactiveWatcherActionDispatchSchema.optional(),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();

function isRemoteIdentity(identity: string | undefined): boolean {
  const clean = identity?.trim();
  return Boolean(
    clean &&
      (isRemoteWorkspaceIdentity(clean) ||
        /^(?:remote|ssh|wsl|docker):/iu.test(clean) ||
        /^[a-z][a-z0-9+.-]*:\/\//iu.test(clean)),
  );
}

export function proactiveWatcherWorkspaceKey(
  room: Pick<ProactiveWatcherRoom, "workspacePath" | "workspaceIdentity">,
): string {
  return room.workspaceIdentity?.trim() || room.workspacePath.trim();
}

export function proactiveWatcherOriginFromRoom(
  room: ProactiveWatcherRoom | null | undefined,
): ProactiveWatcherActionOrigin | null {
  if (!room) return null;
  const workspacePath = room.workspacePath.trim();
  const roomId = room.roomId.trim();
  const workspaceIdentity = room.workspaceIdentity?.trim() || undefined;
  if (!workspacePath || !roomId || isRemoteIdentity(workspaceIdentity)) return null;
  return {
    workspaceKey: workspaceIdentity || workspacePath,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
    roomId,
  };
}

export function proactiveWatcherRoomMatchesOrigin(
  room: ProactiveWatcherRoom | null | undefined,
  origin: ProactiveWatcherActionOrigin | undefined,
): boolean {
  if (!room || !origin) return false;
  const current = proactiveWatcherOriginFromRoom(room);
  if (!current || isRemoteIdentity(origin.workspaceIdentity)) return false;
  return (
    current.workspaceKey === origin.workspaceKey &&
    current.workspacePath === origin.workspacePath &&
    current.roomId === origin.roomId
  );
}

export function proactiveWatcherActionIdempotencyKey(
  action: Pick<ProactiveWatcherPendingAction, "id" | "dispatch">,
): string {
  return action.dispatch?.idempotencyKey ?? `pw-action:${action.id}`;
}

export function validateProactiveWatcherActionApproval(
  file: Pick<ProactiveWatcherFile, "room">,
  action: ProactiveWatcherPendingAction,
): string | null {
  if (action.dispatch?.state === "in_flight" || action.dispatch?.state === "uncertain") {
    return (
      action.dispatch.error ??
      "Delivery of this action could not be confirmed on an earlier attempt; automatic retry is blocked so Orvlet will not send twice. Check the destination and click Decline to clear it."
    );
  }
  if (!action.origin) {
    return "This pending action is missing its originating workspace and Work chat room binding; decline it and run Check now.";
  }
  if (!file.room) {
    return "Choose a Work chat room before running this action.";
  }
  if (isRemoteIdentity(file.room.workspaceIdentity)) {
    return "Connected actions cannot run in a remote workspace.";
  }
  if (!proactiveWatcherRoomMatchesOrigin(file.room, action.origin)) {
    return `The workspace or Work chat room changed since this action was proposed (bound to ${action.origin.workspaceKey} · ${action.origin.roomId}); switch back to the originating room or decline it.`;
  }
  if (action.target?.type === "room" && action.target.roomId && action.target.roomId !== action.origin.roomId) {
    return "The destination Work chat room changed since this action was proposed.";
  }
  if (
    (action.target?.type === "account_mail" || action.target?.type === "account_slack") &&
    (!action.target.accountIdentity || !action.target.accountRevision)
  ) {
    return "This pending action is missing its pinned sender account identity or configuration revision; decline it and run Check now.";
  }
  return null;
}

function targetKey(target: ProactiveWatcherActionTarget | undefined): string {
  if (!target || target.type === "room") return `room:${target?.roomId ?? ""}`;
  if (target.type === "account_mail") return `mail:${target.accountId}:${target.to.join(",")}:${target.subject}`;
  return `slack:${target.accountId}:${target.channel}:${target.text}`;
}

function actionId(
  itemId: string,
  kind: string,
  origin: ProactiveWatcherActionOrigin | null,
  target?: ProactiveWatcherActionTarget,
): string {
  let hash = 2_166_136_261;
  const scope = origin ? ` ${origin.workspaceKey} ${origin.roomId} ${targetKey(target)}` : "";
  for (const char of `${itemId}\u0000${kind}${scope}`) {
    hash ^= char.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16_777_619) >>> 0;
  }
  return `act_${hash.toString(36)}`;
}

/** The exact action a brief item would run; never executed here. */
export function proactiveWatcherPendingAction(
  item: ProactiveWatcherSourceItem,
  now: number,
  room?: ProactiveWatcherRoom | null,
): ProactiveWatcherPendingAction | null {
  if (!item.action) return null;
  const origin = room === undefined ? null : proactiveWatcherOriginFromRoom(room);
  if (room !== undefined && room !== null && !origin) return null;
  const target: ProactiveWatcherActionTarget | undefined =
    item.action.kind === "send" && (!item.action.target || item.action.target.type === "room")
      ? origin
        ? { type: "room", roomId: origin.roomId }
        : item.action.target
      : item.action.target;
  return {
    id: actionId(item.id, item.action.kind, origin, target),
    itemId: item.id,
    kind: item.action.kind,
    summary: item.action.summary,
    ...(item.action.body ? { body: item.action.body } : {}),
    ...(origin ? { origin } : {}),
    ...(target ? { target } : {}),
    createdAt: now,
  };
}

export type ProactiveWatcherAnswer =
  | { ok: true; file: ProactiveWatcherFile; approved: false }
  | { ok: true; file: ProactiveWatcherFile; approved: true; action: ProactiveWatcherPendingAction }
  | { ok: false; file: ProactiveWatcherFile; reason: string };

export function recordProactiveWatcherAnsweredAction(
  existing: readonly string[] | undefined,
  actionIdValue: string,
): string[] {
  return [...new Set([...(existing ?? []), actionIdValue])].slice(-PROACTIVE_WATCHER_ANSWERED_ACTIONS_MAX);
}

export function answerProactiveWatcherAction(
  file: ProactiveWatcherFile,
  actionIdValue: string,
  approve: boolean,
  now: number,
): ProactiveWatcherAnswer {
  const action = file.pendingActions.find((entry) => entry.id === actionIdValue);
  if (!action) return { ok: false, file, reason: "That action is no longer pending." };
  if (approve) {
    const problem = validateProactiveWatcherActionApproval(file, action);
    if (problem) return { ok: false, file, reason: problem };
  }
  const next: ProactiveWatcherFile = {
    ...file,
    answeredActionIds: recordProactiveWatcherAnsweredAction(file.answeredActionIds, actionIdValue),
    pendingActions: file.pendingActions.filter((entry) => entry.id !== actionIdValue),
    updatedAt: now,
  };
  return approve ? { ok: true, file: next, approved: true, action } : { ok: true, file: next, approved: false };
}

function sliceSafeUtf16(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  if (maxChars <= 1) return "…".slice(0, Math.max(maxChars, 0));
  let head = value.slice(0, maxChars - 1);
  const lastCode = head.charCodeAt(head.length - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) head = head.slice(0, -1);
  return `${head}…`;
}

export function boundProactiveWatcherDispatchError(message: string): string {
  const cleaned = message.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim();
  if (!cleaned) return "Delivery could not be confirmed.";
  return sliceSafeUtf16(cleaned, PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS);
}

export function formatProactiveWatcherUncertainError(rawMessage: string): string {
  const prefix = "Delivery could not be confirmed (";
  const suffix =
    "); automatic retry is blocked so Orvlet will not send twice. Check the destination and click Decline to clear it.";
  const cleaned = rawMessage.replace(/[\u0000-\u001f\u007f]+/gu, " ").replace(/\s+/gu, " ").trim() || "The action failed.";
  const maxDetail = PROACTIVE_WATCHER_DISPATCH_ERROR_MAX_CHARS - prefix.length - suffix.length;
  const detail = sliceSafeUtf16(cleaned, maxDetail);
  return boundProactiveWatcherDispatchError(`${prefix}${detail}${suffix}`);
}
