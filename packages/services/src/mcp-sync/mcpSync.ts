import type {
  SkillMcpDependencyInstallRequest,
  SkillMcpDependencyInstallResult,
  LoadCliMcpFromUserDirectoryRequest,
  LoadCliMcpFromUserDirectoryResult,
  McpPresetFileInspection,
  McpPresetListResult,
  McpPresetSaveRequest,
  McpPresetSaveResult,
  McpRegistrySearchRequest,
  McpRegistrySearchResult,
  McpSyncCandidateListResult,
  McpSyncExportResult,
  McpSyncExportedServer,
  McpSyncImportResult,
  McpSyncRemoteStatusResult,
  RemoteSyncWriteAccessResult,
  SaveCliMcpToUserDirectoryRequest,
  OrvletAgentMcpServer,
  OrvletMcpListMode,
  OrvletMcpListResult,
  OrvletMcpInspectCallToolResult,
  OrvletMcpInspectResult,
} from "@orvlet/shared";
import { ServiceChannels } from "@orvlet/shared";
import type { ProjectMcpApprovalUpdate } from "@orvlet/shared/project-mcp-approval";
import { createServiceDescriptor } from "../descriptors.js";

export interface IMcpSyncService {
  installSkillMcpDependency(
    request: SkillMcpDependencyInstallRequest,
  ): Promise<SkillMcpDependencyInstallResult>;
  loadMcpFromUserDirectory(
    request?: LoadCliMcpFromUserDirectoryRequest,
  ): Promise<LoadCliMcpFromUserDirectoryResult>;
  /**
   * workspace MCP server running-state list (originally the UI went directly through orvletAgentService's
   * mcp/list). The actual connect/listTools probing must happen in the agent process (PATH/cwd are workspace-
   * scoped). This service only handles the UI injection — mcp/list is consumed by the host in one place.
   */
  listWorkspaceMcpServerStatuses(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    mcpServers?: OrvletAgentMcpServer[];
    mode?: OrvletMcpListMode;
    /**
     * False: a timed-out read is reported as is, instead of re-asking a newly started status
     * process (ambient reads such as composer suggestions; specs/prompt-suggestions.md).
     */
    timeoutRetry?: boolean;
  }): Promise<OrvletMcpListResult>;
  /** MCP tool inspector (specs/mcp-server-mode.md): what an already connected server offers. */
  inspectWorkspaceMcpServer?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    serverName: string;
  }): Promise<OrvletMcpInspectResult>;
  /** Sign out of an HTTP/SSE MCP server; its next connection signs in again (specs/mcp-oauth-storage.md). */
  signOutWorkspaceMcpServer?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    serverName: string;
    transport: "http" | "sse";
    url: string;
    oauth?: { clientId?: string; scope?: string; redirectPath?: string; clientMetadataUrl?: string };
  }): Promise<{ signedOut: boolean; removed: number }>;
  /**
   * Re-approves a held tool whose definition changed since an earlier session
   * (specs/mcp-tool-definition-changes.md). It names the current definition hash; `approved` is
   * false when the server's definition is now another one.
   */
  approveWorkspaceMcpToolDefinition?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    serverName: string;
    toolName: string;
    definitionHash: string;
  }): Promise<{ approved: boolean }>;
  /** MCP tool inspector: one hand-run tool call under the project's permission rules. */
  callWorkspaceMcpToolFromInspector?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    serverName: string;
    toolName: string;
    arguments: Record<string, unknown>;
    confirmed: boolean;
  }): Promise<OrvletMcpInspectCallToolResult>;
  /**
   * Project MCP servers (specs/tool-approvals.md, "Project MCP servers"): approves the listed
   * servers of a workspace (name and the fingerprint its `mcp/list` status reported) and revokes
   * others, in the file on the machine that runs the workspace's agent. Takes effect at the next
   * task start or Settings → MCP refresh.
   */
  updateProjectMcpApprovals?(
    update: ProjectMcpApprovalUpdate,
  ): Promise<{ approved: string[]; revoked: string[] }>;
  /** Apps page (specs/mcp-apps.md): MCP Apps offered by the connected servers of a workspace. */
  listWorkspaceMcpApps?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
  }): Promise<import("@orvlet/shared").OrvletMcpListAppsResult>;
  /** Apps page: the `ui://` resource of an app, with the same checks as in chat. */
  readWorkspaceMcpAppResource?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    serverName: string;
    uri: string;
  }): Promise<import("@orvlet/shared").OrvletMcpAppReadResourceResult>;
  /** Apps page: an app's tool call under the inspector's rules (same server, app-visible tools). */
  callWorkspaceMcpAppTool?(params: {
    workspacePath: string;
    workspaceIdentity?: string;
    serverName: string;
    toolName: string;
    arguments: Record<string, unknown>;
    confirmed: boolean;
  }): Promise<OrvletMcpInspectCallToolResult>;
  saveMcpToUserDirectory(payload: SaveCliMcpToUserDirectoryRequest): Promise<void>;
  listLocalUserMcpCandidates(): Promise<McpSyncCandidateListResult>;
  listRemoteUserMcpStatuses(params: { names: string[] }): Promise<McpSyncRemoteStatusResult>;
  exportMcpServers(params: { serverIds: string[] }): Promise<McpSyncExportResult>;
  checkRemoteUserMcpWriteAccess(): Promise<RemoteSyncWriteAccessResult>;
  importMcpServers(params: {
    servers: McpSyncExportedServer[];
    localHomeDir: string;
    localWorkspacePath?: string;
    remoteWorkspacePath?: string;
    overwrite?: false;
  }): Promise<McpSyncImportResult>;
  /**
   * One explicit MCP Registry search requested by the user (specs/plugin-sources.md). The result is
   * read-only; nothing is configured until the user saves a server in MCP settings.
   */
  searchMcpRegistry(request: McpRegistrySearchRequest): Promise<McpRegistrySearchResult>;
  /**
   * User-owned MCP connection presets on this Host (specs/mcp-presets.md). Reading, importing,
   * saving and deleting presets uses only local files: no network, no MCP server change.
   */
  listMcpPresets?(): Promise<McpPresetListResult>;
  /** Reads and stages a preset file chosen by the user for review; saves nothing. */
  inspectMcpPresetFile?(request: { filePath: string }): Promise<McpPresetFileInspection>;
  /** Saves exactly the selected entries of a staged review, with their file provenance. */
  saveMcpPresets?(request: McpPresetSaveRequest): Promise<McpPresetSaveResult>;
  deleteMcpPreset?(request: { id: string }): Promise<{ deleted: boolean }>;
}

export const IMcpSyncService = createServiceDescriptor<IMcpSyncService>(ServiceChannels.McpSync);
