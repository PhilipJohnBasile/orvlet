// Host-internal operations of the agent service that must never be reachable over RPC
// (ProxyChannel exposes every method of a registered service). The Local Host reads them with
// getOrvletAgentInternalPort; the renderer cannot.
import type {
  TerminalHandoffBindResult,
  TerminalHandoffGrantResult,
  TerminalHandoffInspectResult,
  TerminalHandoffReleaseResult,
} from "@orvlet/shared/terminal-handoff";
import type { OrvletAutomation } from "@orvlet/shared";
import type { OrvletAgentSessionTarget } from "./orvletAgent.js";
import type { OrvletAgentCreateAutomationParams } from "./orvletAgentPluginParams.js";

export interface OrvletAgentInternalPort {
  /** specs/terminal-handoff.md: the token of a grant stays in the Host. */
  terminalHandoffGrant(params: OrvletAgentSessionTarget): Promise<TerminalHandoffGrantResult>;
  terminalHandoffRelease(params: OrvletAgentSessionTarget & { token: string }): Promise<TerminalHandoffReleaseResult>;
  /** specs/terminal-handoff-after-quit.md: binds the lease to the program's process (token-checked). */
  terminalHandoffBind(
    params: OrvletAgentSessionTarget & { token: string; handoffId: string; ownerPid: number },
  ): Promise<TerminalHandoffBindResult>;
  /** Whether the lease names exactly this detached handoff and live owner; never returns the token. */
  terminalHandoffInspect(
    params: OrvletAgentSessionTarget & { handoffId: string; ownerPid: number },
  ): Promise<TerminalHandoffInspectResult>;
  /** Releases a recovered handoff's lease once its owner has exited; never needs the token. */
  terminalHandoffReleaseRecovered(
    params: OrvletAgentSessionTarget & { handoffId: string; ownerPid: number },
  ): Promise<TerminalHandoffReleaseResult>;
  /**
   * specs/dots.md: an automation whose runs start with a main-agent profile; Host services only.
   * `targetTaskId` only for a bot research follow-up (bound to a research run's own task).
   */
  createProfiledAutomation(
    params: OrvletAgentCreateAutomationParams & { agentProfile: string; targetTaskId?: string },
  ): Promise<OrvletAutomation>;
  /** specs/guided-study.md: a reminder automation whose runs resume one existing task; Host services only. */
  createTaskBoundAutomation(params: OrvletAgentCreateAutomationParams & { targetTaskId: string }): Promise<OrvletAutomation>;
}

export const agentInternalPorts = new WeakMap<object, OrvletAgentInternalPort>();

export function getOrvletAgentInternalPort(service: object): OrvletAgentInternalPort | null {
  return agentInternalPorts.get(service) ?? null;
}
