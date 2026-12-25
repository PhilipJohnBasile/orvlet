// Host service for agent launchers (specs/agent-launchers.md): other coding agents on this Mac
// started or configured against a local model. The Local Host owns launches, set-ups and checks;
// the renderer sends only a target id, an endpoint, a model and a working folder.
import type {
  AgentLauncherCheckRecord,
  AgentLauncherListResult,
  AgentLauncherPreparedLaunch,
  AgentLauncherRequest,
  AgentLauncherSetupPreview,
  AgentLauncherSetupRecord,
  AgentLauncherTargetId,
} from "@orvlet/shared/agent-launchers";
import type { TerminalAgentListItem } from "@orvlet/shared/agent-launcher-extras";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface IAgentLauncherService {
  /** Targets with detection, set-up state and the recorded checks. Never runs anything. */
  list(): Promise<AgentLauncherListResult>;
  /**
   * Prepares a launch in a local folder. The returned id opens a terminal tab
   * (`ITerminalService.create({ handoffId: launchId })`) within 60 seconds, once.
   */
  prepareLaunch(params: { request: AgentLauncherRequest; cwd: string; workspaceIdentity?: string }): Promise<AgentLauncherPreparedLaunch>;
  /** The change Set up would make; nothing is written. */
  previewSetup(params: { request: AgentLauncherRequest }): Promise<AgentLauncherSetupPreview>;
  /** Writes the previewed change with a backup. Refuses when the file changed since the preview. */
  applySetup(params: { request: AgentLauncherRequest; beforeSha256: string; previewSha256?: string }): Promise<AgentLauncherSetupRecord>;
  /** Puts the file back as it was before Set up. `force` restores over later changes. */
  restoreSetup(params: { targetId: AgentLauncherTargetId; force?: boolean }): Promise<{ restored: "backup" | "deleted" }>;
  /** Runs the agent's one-shot mode once against the endpoint and records the result. */
  check(params: { request: AgentLauncherRequest }): Promise<AgentLauncherCheckRecord>;
  /** Explicit Copy key only; this is the only launcher operation that returns a raw Engine key. */
  copyEngineAgentKey(id: string): Promise<string>;
  /** Revokes one Engine key and updates the running Engine's hash-only allowlist. */
  revokeEngineAgentKey(id: string): Promise<void>;
  /** Terminal agents with detection (specs/agent-launchers.md, "Terminal agents"). Runs nothing. */
  listTerminalAgents?(): Promise<TerminalAgentListItem[]>;
  /** Prepares a plain launch of an installed terminal agent in a local folder (no arguments). */
  prepareTerminalAgentLaunch?(params: {
    agentId: string;
    cwd: string;
    workspaceIdentity?: string;
  }): Promise<AgentLauncherPreparedLaunch>;
}

export const IAgentLauncherService = createServiceDescriptor<IAgentLauncherService>(ServiceChannels.AgentLaunchers);
