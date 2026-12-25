// Approvals answered in the room (specs/bot-rooms.md, slice 1h). While a bot's room turn is
// live, its task's pending tool permissions are listed on the room view; the owner's answer is
// forwarded unchanged through the task service, the same path the task view uses. A room grants
// nothing: only options the request itself offers are accepted, and only turns this service
// started are read, so the rooms poll never loads idle bot tasks.
import type { OrvletPermissionRequest } from "@orvlet/shared";
import type { IOrvletTaskService } from "../session/orvletTaskService.js";
import type { TeamRoomApprovalView, TeamRoomsSnapshot } from "./teamRooms.js";

export type TeamRoomApprovalTaskPort = Pick<IOrvletTaskService, "getTaskSnapshot" | "respondPermission">;

export interface LiveRoomTurn {
  taskId: string;
  /** Team log directory of the room's workspace. */
  dir: string;
  roomId: string;
  profileId: string;
  botName: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

const INPUT_PREVIEW_MAX = 600;
const LINE_PREVIEW_MAX = 72;

export const STALE_APPROVAL_MESSAGE = "That request was already answered or has ended.";

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

/** A short readable preview of a tool input: the command or path when there is one. */
export function approvalInputPreview(input: unknown): string | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input === "string") return input.trim() ? clip(input.trim(), INPUT_PREVIEW_MAX) : undefined;
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    for (const key of ["command", "file_path", "path", "url", "pattern"]) {
      const value = record[key];
      if (typeof value === "string" && value.trim()) return clip(value.trim(), INPUT_PREVIEW_MAX);
    }
  }
  try {
    const json = JSON.stringify(input);
    return json && json !== "{}" ? clip(json, INPUT_PREVIEW_MAX) : undefined;
  } catch {
    return undefined;
  }
}

function rawField(request: OrvletPermissionRequest, key: string): unknown {
  return request.raw && typeof request.raw === "object" ? (request.raw as Record<string, unknown>)[key] : undefined;
}

export function approvalView(turn: LiveRoomTurn, request: OrvletPermissionRequest): TeamRoomApprovalView {
  const riskLevel = rawField(request, "riskLevel");
  const tool = (typeof rawField(request, "toolName") === "string" ? (rawField(request, "toolName") as string) : "") || request.kind;
  const inputPreview = approvalInputPreview(rawField(request, "input"));
  return {
    taskId: turn.taskId,
    requestId: request.requestId,
    profileId: turn.profileId,
    botName: turn.botName,
    tool,
    reason: request.description,
    ...(typeof riskLevel === "string" ? { riskLevel } : {}),
    ...(inputPreview ? { inputPreview } : {}),
    options: request.options.map((option) => ({ optionId: option.optionId, name: option.name, kind: option.kind })),
  };
}

/** The command without a leading `cd <project> &&`, which every bot shell call repeats. */
function withoutProjectCd(text: string, workspacePath: string): string {
  const prefix = `cd ${workspacePath} && `;
  const quoted = `cd "${workspacePath}" && `;
  if (text.startsWith(prefix)) return text.slice(prefix.length);
  return text.startsWith(quoted) ? text.slice(quoted.length) : text;
}

/** The short transcript line that records the owner's answer (the card showed the full input). */
export function approvalAnswerLine(view: TeamRoomApprovalView, optionName: string, workspacePath = ""): string {
  const first = view.inputPreview?.split("\n")[0];
  const detail = first ? ` — ${clip(workspacePath ? withoutProjectCd(first, workspacePath) : first, LINE_PREVIEW_MAX)}` : "";
  return `You chose "${optionName}" for ${view.botName}: ${view.tool}${detail}`;
}

export function createRoomApprovals(tasks: TeamRoomApprovalTaskPort) {
  const live = new Map<string, LiveRoomTurn>();

  async function pendingOf(turn: LiveRoomTurn): Promise<OrvletPermissionRequest[]> {
    const snapshot = await tasks
      .getTaskSnapshot({
        taskId: turn.taskId,
        workspacePath: turn.workspacePath,
        ...(turn.workspaceIdentity ? { workspaceIdentity: turn.workspaceIdentity } : {}),
        messageLimit: 1,
        toolLimit: 1,
      })
      .catch(() => null);
    return snapshot?.runtime?.pendingPermissions ?? [];
  }

  async function listRoom(dir: string, roomId: string): Promise<TeamRoomApprovalView[]> {
    const turns = [...live.values()].filter((turn) => turn.dir === dir && turn.roomId === roomId);
    const lists = await Promise.all(
      turns.map(async (turn) => (await pendingOf(turn)).map((request) => approvalView(turn, request))),
    );
    return lists.flat();
  }

  return {
    turnStarted(turn: LiveRoomTurn): void {
      live.set(turn.taskId, turn);
    },
    /** Profile ids with a live room turn in this room (the `!agents-status` "working" state). */
    liveProfiles(dir: string, roomId: string): Set<string> {
      return new Set([...live.values()].filter((turn) => turn.dir === dir && turn.roomId === roomId).map((turn) => turn.profileId));
    },
    turnEnded(taskId: string): void {
      live.delete(taskId);
    },
    /** The snapshot with each live room's pending approvals attached. */
    async attach(snapshot: TeamRoomsSnapshot, dir: string): Promise<TeamRoomsSnapshot> {
      if (![...live.values()].some((turn) => turn.dir === dir)) return snapshot;
      const rooms = await Promise.all(
        snapshot.rooms.map(async (room) => {
          if (room.archived) return room;
          const approvals = await listRoom(dir, room.id);
          return approvals.length > 0 ? { ...room, approvals } : room;
        }),
      );
      return { rooms };
    },
    /** Forward the owner's answer; refused unless the request is still pending on a live room turn. */
    async answer(params: {
      dir: string;
      roomId: string;
      taskId: string;
      requestId: string;
      optionId: string;
    }): Promise<{ ok: true; line: string } | { ok: false; message: string }> {
      const turn = live.get(params.taskId);
      if (!turn || turn.dir !== params.dir || turn.roomId !== params.roomId) return { ok: false, message: STALE_APPROVAL_MESSAGE };
      const request = (await pendingOf(turn)).find((candidate) => candidate.requestId === params.requestId);
      if (!request) return { ok: false, message: STALE_APPROVAL_MESSAGE };
      const option = request.options.find((candidate) => candidate.optionId === params.optionId);
      if (!option) return { ok: false, message: "That is not one of the request's choices." };
      await tasks.respondPermission({
        taskId: turn.taskId,
        workspacePath: turn.workspacePath,
        ...(turn.workspaceIdentity ? { workspaceIdentity: turn.workspaceIdentity } : {}),
        requestId: request.requestId,
        optionId: option.optionId,
        response: option.response,
      });
      return { ok: true, line: approvalAnswerLine(approvalView(turn, request), option.name, turn.workspacePath) };
    },
  };
}
