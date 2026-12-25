// Read-only session replays (specs/session-replay.md), built by the Host that owns the workspace
// from the task's persisted history. No model, no tool, no command, no state.
import { ServiceChannels } from "@orvlet/shared";
import type { SessionReplay } from "@orvlet/shared/session-replay";
import { createServiceDescriptor } from "../descriptors.js";

export interface SessionReplayRequest {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  title?: string;
}

export interface IReplayService {
  getReplay(request: SessionReplayRequest): Promise<SessionReplay>;
}

export const IReplayService = createServiceDescriptor<IReplayService>(ServiceChannels.Replays);
