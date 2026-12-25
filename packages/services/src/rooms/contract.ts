/**
 * Rooms module public contract (specs/model-rooms.md): the Local Host service that owns every room.
 * The renderer uses only this interface; persistence, scheduling and the agent connection are internal.
 */
import type { Event } from "@orvlet/rpc";
import { ServiceChannels } from "@orvlet/shared";
import type {
  RoomConfig,
  RoomListItem,
  RoomSnapshot,
  RoomStreamEvent,
} from "@orvlet/shared/model-rooms";
import { createServiceDescriptor } from "../descriptors.js";

export type { RoomConfig, RoomListItem, RoomSnapshot, RoomStreamEvent } from "@orvlet/shared/model-rooms";

export interface RoomWorkspaceRef {
  workspacePath: string;
  workspaceIdentity?: string;
}

export type RoomControlAction = "run" | "pause" | "step" | "stop" | "skip-turn" | "pick" | "mute" | "unmute" | "typing";

export interface RoomControlRequest {
  roomId: string;
  action: RoomControlAction;
  /** For `pick`: the speaker who goes next; for `mute` / `unmute` (live mode): the speaker. */
  participantId?: string;
}

export interface IRoomService {
  /** Rooms of the project (when given) and global rooms, newest first; `query` searches titles, topics and transcripts. */
  listRooms(params: { workspace?: RoomWorkspaceRef; query?: string }): Promise<RoomListItem[]>;
  getRoom(params: { roomId: string }): Promise<RoomSnapshot | null>;
  /** Validates and saves a new room in the `ready` state; nothing runs until Run or Step. */
  createRoom(params: { config: RoomConfig }): Promise<RoomSnapshot>;
  /** Replaces the configuration of a room that is not running. */
  updateRoom(params: { roomId: string; config: RoomConfig }): Promise<RoomSnapshot>;
  /** Stops the room when it runs, then removes its file. */
  deleteRoom(params: { roomId: string }): Promise<void>;
  /** Run, Pause, Step, Stop, Skip my turn, pick the next speaker; live: mute, unmute, "I am typing". */
  controlRoom(params: RoomControlRequest): Promise<RoomSnapshot>;
  /** The person's message; `@Name` makes that speaker answer next. */
  postMessage(params: { roomId: string; text: string }): Promise<RoomSnapshot>;
  /** Allow once or deny the tool call the room waits for. */
  answerApproval(params: { roomId: string; operationId: string; requestId: string; decision: "allow" | "deny" }): Promise<RoomSnapshot>;
  /** Adds a summary of the whole transcript by the room's summariser. */
  summarizeRoom(params: { roomId: string }): Promise<RoomSnapshot>;
  /** The room as Markdown with a suggested file name. */
  exportRoom(params: { roomId: string }): Promise<{ fileName: string; markdown: string }>;
  readonly onDidChangeRoom: Event<RoomSnapshot>;
  readonly onDidStreamRoom: Event<RoomStreamEvent>;
  readonly onDidDeleteRoom: Event<{ roomId: string }>;
}

export const IRoomService = createServiceDescriptor<IRoomService>(ServiceChannels.Rooms);
