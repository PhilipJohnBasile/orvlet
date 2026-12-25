// Host implementation of IReplayService (specs/session-replay.md): reads the task's persisted
// snapshot, its subagent list and each subagent's snapshot, then runs the pure builder. It only
// reads; it never sends a prompt or command, never starts a tool and never calls a model.
import type { OrvletSessionSubagentsResult } from "@orvlet/shared";
import {
  buildSessionReplay,
  SESSION_REPLAY_LIMITS,
  type SessionReplay,
  type SessionReplaySubagentInput,
  type SessionReplaySubagentStatus,
} from "@orvlet/shared/session-replay";
import type { IOrvletAgentService } from "#src/orvlet-agent/orvletAgent.js";
import type { IOrvletTaskService } from "#src/session/orvletTaskService.js";
import type { IReplayService, SessionReplayRequest } from "./replay.js";

export type ReplayTaskPort = Pick<IOrvletTaskService, "getTaskSnapshot">;
export type ReplayAgentPort = Pick<IOrvletAgentService, "listSessionSubagents">;

const TASK_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,200}$/u;
const SUBAGENT_PAGE = 50;

export class ReplayRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayRequestError";
  }
}

function validate(request: SessionReplayRequest): SessionReplayRequest {
  if (!request || typeof request !== "object") throw new ReplayRequestError("The replay request is not valid.");
  if (typeof request.workspacePath !== "string" || !request.workspacePath.trim()) {
    throw new ReplayRequestError("A project folder is required.");
  }
  if (typeof request.taskId !== "string" || !TASK_ID.test(request.taskId)) {
    throw new ReplayRequestError("The task id is not valid.");
  }
  const identity = typeof request.workspaceIdentity === "string" ? request.workspaceIdentity.trim() : "";
  const title = typeof request.title === "string" ? request.title.trim().slice(0, 500) : "";
  return {
    workspacePath: request.workspacePath,
    ...(identity ? { workspaceIdentity: identity } : {}),
    taskId: request.taskId,
    ...(title ? { title } : {}),
  };
}

type SubagentListing = OrvletSessionSubagentsResult["running"][number] | OrvletSessionSubagentsResult["ended"]["items"][number];

function replayStatus(status: SubagentListing["status"]): SessionReplaySubagentStatus {
  switch (status) {
    case "success":
    case "failed":
    case "cancelled":
    case "lost":
      return status;
    default:
      return "running";
  }
}

async function listAllSubagents(
  agent: ReplayAgentPort,
  target: { workspacePath: string; workspaceIdentity?: string; sessionId: string },
): Promise<{ items: SubagentListing[]; total: number }> {
  const first = await agent.listSessionSubagents({ ...target, endedLimit: SUBAGENT_PAGE });
  const items: SubagentListing[] = [...first.running, ...first.ended.items];
  let cursor = first.ended.nextCursor;
  // Only as many pages as the replay can hold.
  while (cursor && items.length < SESSION_REPLAY_LIMITS.subagents) {
    const page = await agent.listSessionSubagents({ ...target, endedLimit: SUBAGENT_PAGE, endedCursor: cursor });
    items.push(...page.ended.items);
    cursor = page.ended.nextCursor;
  }
  return { items, total: Math.max(items.length, first.running.length + first.ended.total) };
}

export function createReplayService(options: {
  tasks: ReplayTaskPort;
  agent: ReplayAgentPort;
  now?: () => number;
}): IReplayService {
  const now = options.now ?? Date.now;
  return {
    async getReplay(rawRequest): Promise<SessionReplay> {
      const request = validate(rawRequest);
      const workspace = {
        workspacePath: request.workspacePath,
        ...(request.workspaceIdentity ? { workspaceIdentity: request.workspaceIdentity } : {}),
      };
      const snapshot = await options.tasks.getTaskSnapshot({
        ...workspace,
        taskId: request.taskId,
        clientMode: "desktop-continuous",
      });
      if (!snapshot) throw new ReplayRequestError("This task has no recorded history on its host.");
      let listing: { items: SubagentListing[]; total: number } = { items: [], total: 0 };
      try {
        listing = await listAllSubagents(options.agent, { ...workspace, sessionId: request.taskId });
      } catch {
        // A task without readable subagent records is replayed without them.
      }
      const kept = listing.items
        .slice()
        .sort((left, right) => (left.startedAt ?? 0) - (right.startedAt ?? 0))
        .slice(0, SESSION_REPLAY_LIMITS.subagents);
      const subagents: SessionReplaySubagentInput[] = [];
      for (const item of kept) {
        let messages: SessionReplaySubagentInput["messages"] = null;
        try {
          const child = await options.tasks.getTaskSnapshot({
            ...workspace,
            taskId: item.childSessionId,
            clientMode: "desktop-continuous",
          });
          messages = child?.messages ?? null;
        } catch {
          messages = null;
        }
        subagents.push({
          childSessionId: item.childSessionId,
          ...(item.toolCallId ? { toolCallId: item.toolCallId } : {}),
          agentType: item.subagentType,
          title: item.title,
          status: replayStatus(item.status),
          ...(item.summary ? { summary: item.summary } : {}),
          ...(item.startedAt !== undefined ? { startedAt: item.startedAt } : {}),
          messages,
        });
      }
      const replay = buildSessionReplay({
        taskId: request.taskId,
        title: request.title || snapshot.meta?.title || "Untitled task",
        messages: snapshot.messages,
        subagents,
        now: now(),
      });
      const omittedSubagents = Math.max(0, listing.total - subagents.length);
      return omittedSubagents
        ? { ...replay, omitted: { ...replay.omitted, subagents: (replay.omitted?.subagents ?? 0) + omittedSubagents } }
        : replay;
    },
  };
}
