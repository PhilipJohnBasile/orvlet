// Host service for external coding agents (specs/external-agents.md): the catalog with availability
// for the Agent menu and Settings, and the user's custom entries. It never starts an agent.
import type { Event } from "@orvlet/rpc";
import type {
  CustomExternalAgent,
  ExternalAgentCompactionSettings,
  ExternalAgentListResult,
} from "@orvlet/shared/external-agents";
import type { CursorDiskConfigSummary } from "@orvlet/shared/cursor-local";
import type { OpenCodeServerView } from "@orvlet/shared/opencode-server";
import type { AcpRegistry } from "./acpRegistry.js";
import { ServiceChannels } from "@orvlet/shared";
import { createServiceDescriptor } from "../descriptors.js";

export type { AcpRegistry, AcpRegistryAgent } from "./acpRegistry.js";

export type ExternalAgentCustomEntryInput = Pick<CustomExternalAgent, "id" | "title"> & {
  /** Only for editing a named instance's title, accent or enabled state. The existing binding must match. */
  instanceOf?: string;
  /** Exactly one of `command` and `aguiUrl` (a loopback AG-UI endpoint, specs/ag-ui-agents.md). */
  command?: string;
  aguiUrl?: string;
  args?: string[];
  env?: string[];
  /** How the command is spoken to; default `acp` (row 3066: a second Claude instance). */
  protocol?: "acp" | "codex-app-server" | "claude-stream-json" | "cursor-local" | "pi-rpc" | "muse-msp";
  /** Values set for this agent only (row 3104); never secrets. */
  envValues?: Record<string, string>;
  /** Names of values kept in the credential store, not in the file (row 3104). */
  sensitiveEnv?: string[];
  /** Values to store for those names now; a name kept without a value keeps its stored value. Never returned or logged. */
  sensitiveEnvValues?: Record<string, string>;
  /** Turned off without deleting; its task history stays. */
  disabled?: boolean;
  /** The entry's own accent colour, #rrggbb (row 3104). */
  accent?: string;
};

export type { AgentSignInMethod, AgentSignInPhase, AgentSignInState } from "./agentSignIn.js";
export type { AgentNativeSession } from "./agentSessionList.js";
import type { AgentSignInState } from "./agentSignIn.js";

export interface IExternalAgentService {
  /** No payload. Re-read the catalog of this Host when a missing command becomes available. */
  readonly onDidChangeAvailability?: Event<void>;
  /** Check only the missing commands from the last list. Never runs one. */
  refreshMissingAgentCommands?(): Promise<void>;
  /** Built-in and custom agents with whether each is installed on this machine. */
  listAgents(): Promise<ExternalAgentListResult>;
  /** Adds or replaces a custom entry (`previousId` renames it). Returns the new list. */
  saveCustomAgent(params: {
    entry: ExternalAgentCustomEntryInput;
    previousId?: string;
  }): Promise<ExternalAgentListResult>;
  /** Removes a custom entry (and the managed files of a registry install). Returns the new list. */
  removeCustomAgent(params: { id: string }): Promise<ExternalAgentListResult>;
  /** Persists the local Claude compaction preferences without changing agent credentials or args. */
  saveCompactionSettings(params: {
    id: string;
    settings: ExternalAgentCompactionSettings;
  }): Promise<ExternalAgentListResult>;
  /** The agent's own sessions for a project (row 3101); refused when the agent does not announce session listing. */
  listAgentSessions(params: { id: string; workspacePath: string }): Promise<import("./agentSessionList.js").AgentNativeSession[]>;
  /** Turns a built-in agent off or on in Settings (row 3108); its tasks and history stay. Returns the new list. */
  saveBuiltInDisabled(params: { id: string; disabled: boolean }): Promise<ExternalAgentListResult>;
  /** Remembers that `taskId` was imported from the agent's native session, so importing it again opens that task. */
  recordAgentSessionImport(params: { id: string; nativeSessionId: string; workspacePath: string; taskId: string }): Promise<void>;
  /** Starts the agent only to read its sign-in methods (row 3097). Refused for an agent that does not speak ACP. */
  startAgentSignIn(params: { id: string }): Promise<AgentSignInState>;
  /** A terminal sign-in method's command, prepared for an Orvlet terminal tab (row 3097); the tab takes it by `launchId`. */
  prepareSignInTerminal(params: { id: string; sessionId: string; methodId: string; cwd: string }): Promise<{ launchId: string; title: string; cwd: string; commandLine: string }>;
  /** Host only: the prepared terminal program for a `launchId`, once (the terminal tab takes it). Not for the UI. */
  takeSignInLaunch?(launchId: string): import("../terminal/terminal.js").TerminalProgramLaunch | null;
  /** Starts one of the agent's methods and returns at once; follow it with `getAgentSignInState`. */
  authenticateAgent(params: { sessionId: string; methodId: string }): Promise<AgentSignInState>;
  getAgentSignInState(params: { sessionId: string }): Promise<AgentSignInState>;
  /** Cancel: stops the wait and the agent. */
  cancelAgentSignIn(params: { sessionId: string }): Promise<AgentSignInState>;
  /** The agent's own sign-out, when it announced one. */
  signOutAgentSession(params: { sessionId: string }): Promise<AgentSignInState>;
  closeAgentSignIn(params: { sessionId: string }): Promise<void>;
  /** Runs the agent's `--version` once, because the user opened its card. Never runs on a timer. */
  getAgentVersion(params: { id: string }): Promise<{ version?: string }>;
  /**
   * Runs the tool's own update command. Refuses unless `confirmedCommand` equals the exact command line
   * the list item showed (`updateCommand`), so only a command the user saw can run.
   */
  updateAgent(params: { id: string; confirmedCommand: string }): Promise<{ ok: boolean; output: string }>;
  /**
   * Runs the tool's own sign-out command so it forgets its own credentials (Orvlet stores none). Refuses unless
   * `confirmedCommand` equals the exact command line the list item showed (`signOutCommand`). Task history stays.
   */
  signOutAgent(params: { id: string; confirmedCommand: string }): Promise<{ ok: boolean; output: string }>;
  /** One explicit request to the public ACP Registry (specs/external-agents.md, row 3093). */
  fetchRegistry(): Promise<AcpRegistry>;
  /**
   * Installs one agent from the last fetched registry into the Orvlet-owned folder. Refuses unless
   * `confirmedDownload` is true: the user confirmed the download.
   */
  installRegistryAgent(params: { id: string; confirmedDownload: boolean }): Promise<ExternalAgentListResult>;
  /** Per-agent Orvlet MCP tool selection (row 3100); an absent agent means the bridge is off. */
  getMcpTools(): Promise<ExternalAgentMcpToolsView>;
  /** Sets one agent's tools (empty turns it off); unknown tool names are refused. */
  saveMcpTools(params: { id: string; tools: readonly string[] }): Promise<ExternalAgentMcpToolsView>;
  /** Agents whose approval requests follow the task's permission mode (row 3098); off by default. */
  getModeApprovals(): Promise<ExternalAgentModeApprovalsView>;
  saveModeApproval(params: { id: string; enabled: boolean }): Promise<ExternalAgentModeApprovalsView>;
  /** Agents that may run their commands through Orvlet terminals (row 3099); off by default, each command still asks. */
  getClientTerminals(): Promise<ExternalAgentModeApprovalsView>;
  saveClientTerminal(params: { id: string; enabled: boolean }): Promise<ExternalAgentModeApprovalsView>;
  /**
   * Saves the URL of an already running OpenCode server and, when given, its password in the Host's
   * OS-backed credential store, then performs one explicit version check (row 3114). A failed
   * password or network check writes nothing.
   */
  saveOpenCodeServer(params: { id: string; url: string; password?: string }): Promise<OpenCodeServerView>;
  /** One explicit version check against the saved server; never runs on a timer. */
  testOpenCodeServer(params: { id: string }): Promise<OpenCodeServerView>;
  /**
   * One explicit refresh of models, commands, skills and agents. A failure keeps the last successful
   * catalog in the returned view.
   */
  refreshOpenCodeServer(params: { id: string }): Promise<OpenCodeServerView>;
  /** Forgets the server URL, its version state and its saved password. */
  removeOpenCodeServer(params: { id: string }): Promise<OpenCodeServerView>;
  /**
   * Stores a user-supplied Cursor API key in the Host's OS-backed credential store (row 3109).
   * Write-only: the stored key is never returned to the renderer and never logged.
   */
  saveCursorApiKey(params: { apiKey: string }): Promise<ExternalAgentListResult>;
  /**
   * Forgets Orvlet's stored Cursor API key without modifying Cursor's own auth store or task history.
   */
  clearCursorApiKey(): Promise<ExternalAgentListResult>;
  /**
   * Read-only inspection of Cursor's on-disk MCP server and plugin configurations
   * (`~/.cursor/mcp.json`, workspace `.cursor/mcp.json`, plugins). Secret values are redacted.
   */
  inspectCursorConfig(params: { workspacePath?: string }): Promise<CursorDiskConfigSummary>;
}

export interface ExternalAgentModeApprovalsView {
  agents: Record<string, boolean>;
}

export interface ExternalAgentMcpToolsView {
  tools: Record<string, readonly string[]>;
}

export const IExternalAgentService = createServiceDescriptor<IExternalAgentService>(
  ServiceChannels.ExternalAgents,
);
