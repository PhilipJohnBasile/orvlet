/**
 * Engine builds module: the Local Host facade contract (specs/agent-built-inference-engines.md,
 * "Local Host service, window and agent tool"). A second public entrypoint so each contract stays
 * small; the run owner's contract is contract.ts.
 */
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

/**
 * The Local Host facade the window and the agent's EngineBuild tool use (specs/agent-built-inference-engines.md,
 * "Local Host service, window and agent tool"). Every request is `unknown` at this boundary and validated inside.
 */
export interface IEngineBuildHostService {
  /** One window request (`engineBuildHostRequestSchema`); always a user action. */
  handle(request: unknown): Promise<import("@orvlet/shared/engine-builds-host").EngineBuildHostResult>;
  /** One agent tool request (`engineBuildAgentRequestSchema`) for the agent's own workspace; returns model-facing text. */
  agent(request: unknown, context: { agentName: string; workspacePath: string; workspaceIdentity?: string; signal?: AbortSignal }): Promise<string>;
  /** Stops a serving engine and cancels a running attempt (Host shutdown). */
  dispose(): Promise<void>;
}

export const IEngineBuildHostService = createServiceDescriptor<IEngineBuildHostService>(ServiceChannels.EngineBuilds);
