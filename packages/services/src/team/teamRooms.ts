// Bot rooms of the Local Host's projects (specs/bot-rooms.md). Rooms fold from the project's
// team log; this service writes the user's room changes and messages as events and delivers
// addressed messages into bot sessions (tasks). Local Host only, like the team board.
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";
import type { TeamBoardRef } from "./teamBoard.js";

export interface TeamRoomMemberView {
  profileId: string;
  /** Teammate name on the log (the profile id without a leading `custom:`). */
  name: string;
  alias?: string;
  /** Owner-set tool limit for this room (narrows the profile's tools). */
  tools?: string[];
  /** Coordinator inbox note and what the bot last read of it and of the brief (specs/bot-rooms.md, "Inbox notes"). */
  inbox?: { text: string; version: number };
  inboxRead?: { inbox: number; brief: number; ack?: string; at: number };
  /** The bot session's task id when one is recorded; the desktop joins live status itself. */
  taskId?: string;
  /** The thread of the bot's latest delivery, when it was in one (specs/bot-rooms.md, "Threads"). */
  thread?: string;
}

export interface TeamRoomMessageView {
  id: string;
  from: string;
  body: string;
  at: number;
  seq: number;
  /** The thread root id when the message is a thread reply (specs/bot-rooms.md, "Threads"). */
  thread?: string;
}

/** Knowledge a room holds (specs/bot-rooms.md, slice 1f), briefed to every bot. */
export interface TeamRoomDocumentView {
  id: string;
  name: string;
  description?: string;
  instructions?: string;
  content: string;
}

/** Something a room points at — a workspace path or a URL. */
export interface TeamRoomReferenceView {
  id: string;
  label: string;
  target: string;
  instructions?: string;
}

/** One choice a pending permission request offers, with the request's own label. */
export interface TeamRoomApprovalOptionView {
  optionId: string;
  name: string;
  kind: string;
}

/**
 * A tool permission a bot's live room turn is waiting on (specs/bot-rooms.md, slice 1h). The
 * request belongs to the bot's task; the room only shows it and forwards the owner's answer.
 */
export interface TeamRoomApprovalView {
  taskId: string;
  requestId: string;
  profileId: string;
  /** The bot's teammate name. */
  botName: string;
  tool: string;
  reason: string;
  riskLevel?: string;
  /** Clipped preview of the tool input, when it has one. */
  inputPreview?: string;
  options: TeamRoomApprovalOptionView[];
}

/** A job any member can hold; `@name` reaches the holder (specs/bot-rooms.md, "Roles"). */
export interface TeamRoomRoleView {
  id: string;
  name: string;
  instructions?: string;
  /** Profile id of the holder, when the role is held. */
  holder?: string;
}

/** A recurring prompt addressed to a bot or role (specs/bot-rooms.md, "Scheduled room work"). */
export interface TeamRoomScheduleView {
  id: string;
  everyMinutes: number;
  /** Member name/alias or role name, without the `@`. */
  to: string;
  prompt: string;
  enabled: boolean;
}

/** A plan the manager bot proposed and the owner has not answered (specs/bot-rooms.md, "Manager bot"). */
export interface TeamRoomPlanView {
  messageId: string;
  summary: string;
  /** One readable line per action. */
  actions: string[];
  /** Set when the plan could not be read; such a plan cannot be approved. */
  error?: string;
  /** The thread the plan was posted in. */
  thread?: string;
}

export interface TeamRoomView {
  id: string;
  slug: string;
  channel: string;
  title: string;
  instructions?: string;
  /** Version of the shared brief (instructions and documents); bots report which version they read. */
  briefVersion: number;
  archived: boolean;
  members: TeamRoomMemberView[];
  documents: TeamRoomDocumentView[];
  references: TeamRoomReferenceView[];
  roles: TeamRoomRoleView[];
  schedules: TeamRoomScheduleView[];
  /** The most recent room messages, oldest first (bounded tail). */
  messages: TeamRoomMessageView[];
  /** Tool permissions the room's bots are waiting on during live room turns. */
  approvals?: TeamRoomApprovalView[];
  /** The manager bot's pending plans. */
  plans?: TeamRoomPlanView[];
}

export interface TeamRoomsSnapshot {
  rooms: TeamRoomView[];
}

/**
 * Push notification emitted by the Local Host whenever a project's rooms snapshot changes
 * (specs/bot-rooms.md, "Live push and streaming transcript updates"). Scoped strictly by the
 * canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`).
 */
export interface TeamRoomsChangeEvent {
  /** Canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`). */
  workspaceKey: string;
  /** Monotonic event revision from this Local Host instance for stale-push defense. */
  revision: number;
  snapshot: TeamRoomsSnapshot;
}

/**
 * Live streaming delta or active-step update for one bot working in a room turn
 * (specs/bot-rooms.md, "Live push and streaming transcript updates"). Transient presentation
 * projection only; persisted messages remain owned by the team log snapshot.
 */
export interface TeamRoomStreamEvent {
  /** Canonical workspace identity (`workspaceIdentity?.trim() || workspacePath`). */
  workspaceKey: string;
  roomId: string;
  profileId: string;
  taskId: string;
  /** Thread root id where the bot's live row belongs, when working in a thread. */
  thread?: string;
  /** Monotonic per-turn sequence; consumers ignore out-of-order or duplicate `seq`. */
  seq: number;
  kind: "delta" | "snapshot" | "step" | "clear";
  /** Partial assistant text chunk (`delta`) or full partial text (`snapshot`). */
  text?: string;
  /** Concise active-step label (e.g. "Thinking", "Running Bash", "Reading src/app.ts"). */
  step?: string;
}

export type TeamRoomChange =
  | {
      kind: "create";
      slug: string;
      title: string;
      instructions?: string;
      members?: { profileId: string; alias?: string }[];
    }
  | { kind: "rename"; roomId: string; title: string }
  | { kind: "instructions"; roomId: string; instructions: string | null }
  | { kind: "member"; roomId: string; profileId: string; alias?: string | null; tools?: string[] | null; inbox?: string | null }
  | { kind: "memberRemoved"; roomId: string; profileId: string }
  | {
      kind: "document";
      roomId: string;
      document: { id?: string; name: string; description?: string; instructions?: string; content: string };
    }
  | { kind: "documentRemoved"; roomId: string; documentId: string }
  | {
      kind: "reference";
      roomId: string;
      reference: { id?: string; label: string; target: string; instructions?: string };
    }
  | { kind: "referenceRemoved"; roomId: string; referenceId: string }
  | { kind: "role"; roomId: string; role: { id?: string; name: string; instructions?: string; holder?: string | null } }
  | { kind: "roleRemoved"; roomId: string; roleId: string }
  | { kind: "schedule"; roomId: string; schedule: { id?: string; everyMinutes: number; to: string; prompt: string; enabled: boolean } }
  | { kind: "scheduleRemoved"; roomId: string; scheduleId: string }
  | { kind: "archive"; roomId: string };

export type TeamRoomChangeResult =
  | { ok: true; rooms: TeamRoomsSnapshot }
  | { ok: false; reason: string; message: string; rooms: TeamRoomsSnapshot };

export type TeamRoomPostResult =
  | {
      ok: true;
      deliveredTo: string[];
      /** The posted message and the thread it lives in (its own id when it starts one). */
      messageId?: string;
      thread?: string;
      rooms: TeamRoomsSnapshot;
    }
  | { ok: false; reason: string; message: string; rooms: TeamRoomsSnapshot };

export interface TeamRoomTemplate {
  id: string;
  name: string;
  description: string;
  builtIn: boolean;
  instructions?: string;
  /** Bot profile ids invited when a room starts from the template. */
  members: string[];
  roles: { name: string; instructions?: string; holder?: string }[];
  documents: { name: string; description?: string; instructions?: string; content: string }[];
  references: { label: string; target: string; instructions?: string }[];
}


/**
 * What the data really provides about one member's work in a room (specs/bot-rooms.md, "Usage").
 * Every optional field is omitted when the source does not have it; nothing is estimated.
 */
export interface TeamRoomMemberUsage {
  profileId: string;
  name: string;
  /** Deliveries to this bot, counted from the room log's "was briefed with" lines. */
  turns: number;
  /** Time of the latest delivery line. */
  lastActiveAt?: number;
  /** Model and provider recorded on the bot's task. */
  model?: string;
  provider?: string;
  /** Sum of the bot task's recorded assistant-turn durations; omitted when its history is cut. */
  workedMs?: number;
  /** Context window in use now (not a cumulative token count), when the task reports it. */
  contextTokens?: number;
  /** Cumulative input tokens the task's usage record reports (specs/model-cost-and-budgets.md). */
  inputTokens?: number;
  /** Cumulative output tokens the task's usage record reports. */
  outputTokens?: number;
  /** Cumulative total tokens (input plus output) the task's usage record reports. */
  totalTokens?: number;
  /** Cost the task reports, when it reports one. */
  cost?: { amount: number; currency: string };
}

export interface TeamRoomUsage {
  roomId: string;
  members: TeamRoomMemberUsage[];
  total: { turns: number; lastActiveAt?: number; workedMs?: number; totalTokens?: number };
}

export interface ITeamRoomsService {
  /** Per-member and total usage of one room from the log and the bots' tasks; empty for an unknown room. */
  getRoomUsage(params: TeamBoardRef & { roomId: string }): Promise<TeamRoomUsage>;
  /** The rooms of the project with a bounded message tail each; empty when there is no log yet. */
  getTeamRooms(params: TeamBoardRef): Promise<TeamRoomsSnapshot>;
  /** A room change by the user (actor `user`); a refused change returns the current rooms. */
  changeTeamRoom(params: TeamBoardRef & { change: TeamRoomChange }): Promise<TeamRoomChangeResult>;
  /**
   * Post the owner's message to a room and deliver it to the bots it addresses (specs/bot-rooms.md):
   * each addressed bot's session is started if needed and prompted; `deliveredTo` lists the bots
   * actually prompted.
   */
  postRoomMessage(params: TeamBoardRef & { roomId: string; body: string; threadId?: string }): Promise<TeamRoomPostResult>;
  /**
   * Answer a bot's pending tool permission from the room with one of the request's own options
   * (specs/bot-rooms.md, slice 1h). Refused when the request is no longer pending.
   */
  /** Built-in and saved room templates (specs/bot-rooms.md, "Room templates"). */
  listRoomTemplates(): Promise<TeamRoomTemplate[]>;
  /** A new room with the template's bots, roles, brief, documents and references. */
  createRoomFromTemplate(params: TeamBoardRef & { templateId: string; slug: string; title: string }): Promise<TeamRoomChangeResult>;
  /** Save a room's setup (no messages or sessions) as the owner's own template. */
  saveRoomAsTemplate(params: TeamBoardRef & { roomId: string; name: string }): Promise<{ ok: true; templates: TeamRoomTemplate[] } | { ok: false; message: string }>;
  removeRoomTemplate(params: { templateId: string }): Promise<TeamRoomTemplate[]>;
  /** Create the manager bot profile and its #manager room (idempotent). */
  setupManager(params: TeamBoardRef): Promise<TeamRoomChangeResult>;
  /** Approve (apply as the owner) or decline a manager plan; answered once. */
  answerRoomPlan(params: TeamBoardRef & { roomId: string; messageId: string; approve: boolean }): Promise<TeamRoomChangeResult>;
  answerRoomApproval(
    params: TeamBoardRef & { roomId: string; taskId: string; requestId: string; optionId: string },
  ): Promise<TeamRoomChangeResult>;
  /** Pushed by the Local Host whenever a project's rooms snapshot changes. */
  readonly onDidChangeTeamRooms: Event<TeamRoomsChangeEvent>;
  /** Pushed by the Local Host while a delivered bot turn streams partial text or active steps. */
  readonly onDidStreamTeamRoom: Event<TeamRoomStreamEvent>;
}

export const ITeamRoomsService = createServiceDescriptor<ITeamRoomsService>(ServiceChannels.TeamRooms);
