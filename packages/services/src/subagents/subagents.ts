import type {
  OrvletProvider,
  AgentSummary,
  AgentsListResult,
  AgentCreateParams,
  AgentUpdateParams,
  AgentDeleteParams,
  AgentFileTarget,
  AgentRevisionRestoreParams,
  AgentRevisionSummary,
  DeletedAgentSummary,
  BuiltInSubagentModelOverrideParams,
  PluginSubagentModelOverrideParams,
  SubagentsListMode,
  AgentProvisioningResolution,
} from "@orvlet/shared";
import type {
  AgentProvisioningApplyResult,
  AgentProvisioningPlanResult,
  AgentProvisioningRevokeResult,
  ProvisionedAgentView,
} from "./subagentProvisioning.js";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export interface ISubagentsService {
  list(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    provider?: OrvletProvider;
    mode?: SubagentsListMode;
  }): Promise<AgentsListResult>;

  setEnabled(params: { agentId: string; enabled: boolean }): Promise<void>;

  setBuiltInModelOverride(params: BuiltInSubagentModelOverrideParams): Promise<void>;

  /** Only overwrites user state in full; does not modify the plugins Markdown. */
  setPluginAgentModelOverride(params: PluginSubagentModelOverrideParams): Promise<void>;

  /** Root directory of the user-level agent corresponding to the current scan source (compatible with the built-in scan order; uses buildUserRoots' first entry). */
  getPrimaryUserAgentsDirectory(params: { provider: OrvletProvider }): Promise<{ path: string }>;

  /** Creating a new agent file */
  createAgent(params: AgentCreateParams): Promise<{ agent: AgentSummary }>;

  /** Updated an existing agent file */
  updateAgent(params: AgentUpdateParams): Promise<{ agent: AgentSummary }>;

  /** delete agent file */
  deleteAgent(params: AgentDeleteParams): Promise<void>;

  /** Earlier versions of a profile file, newest first (specs/agent-profiles.md, "Revisions"). */
  listAgentRevisions(params: AgentFileTarget): Promise<{ revisions: AgentRevisionSummary[] }>;

  /** The content of one revision. */
  getAgentRevision(params: AgentFileTarget & { revisionId: string }): Promise<{ content: string }>;

  /** Writes a revision back (the current file is kept as a revision first). */
  restoreAgentRevision(params: AgentRevisionRestoreParams): Promise<{ agent: AgentSummary }>;

  /** Agent provisioning manifest (specs/agent-profiles.md): export the user's profiles with their local identities. */
  exportProvisioningManifest(params: { organizationName: string }): Promise<{ text: string; count: number }>;
  /** What importing a manifest would do, with each entry and its provider references as this Host resolves them; writes nothing. */
  planProvisioningImport(params: { text: string }): Promise<AgentProvisioningPlanResult>;
  /** Applies a manifest; conflicts default to skip. Written profiles stay inactive until activated. */
  applyProvisioningImport(params: {
    text: string;
    resolutions?: Record<string, AgentProvisioningResolution>;
    provider: OrvletProvider;
  }): Promise<AgentProvisioningApplyResult>;
  /** Imported profiles with their identity, activation state and provider references. */
  listProvisionedAgents(): Promise<{ agents: ProvisionedAgentView[] }>;
  /** The user's explicit activation of one imported profile. */
  activateProvisionedAgent(params: { name: string }): Promise<{ agents: ProvisionedAgentView[] }>;
  /** Removes the profiles this manifest provisioned that are still identical to it; never touches credentials. */
  revokeProvisioning(params: { text: string }): Promise<AgentProvisioningRevokeResult>;

  /** Profile files of a scope that were deleted and can be restored from a revision. */
  listDeletedAgents(params: Omit<AgentFileTarget, "filePath">): Promise<{ agents: DeletedAgentSummary[] }>;
}

export const ISubagentsService = createServiceDescriptor<ISubagentsService>(
  ServiceChannels.Subagents,
);
