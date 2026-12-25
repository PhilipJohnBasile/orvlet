import type {
  ConfigPort,
  ConfigProvenanceReport,
  LoggerFactory,
  McpServerConfig,
  McpToolHooksConfig,
  RuntimeConfig,
  RuntimeConfigPatch,
  WorkspaceHookBundleSnapshot,
} from "@orvlet/contracts";
import type { WorkspaceHookRuntimeRoot } from "@orvlet/shared/workspace-hook-discovery";
import type { LoadedConfig } from "./file-config.adapter.js";

export interface ConfigFactoryOptions {
  /** Path to user config file (default: ~/.orvlet/cli/config.json) */
  userConfigPath?: string;
  /** Path to project config file */
  projectConfigPath?: string;
  /** Working directory used to discover project config files */
  workingDirectory?: string;
  /** Opaque workspace identity supplied by the existing Host resolver; local callers fall back to workspacePath. */
  workspaceIdentity?: string;
  /** Environment variables (default: process.env) */
  env?: Record<string, string | undefined>;
  /** CLI overrides (highest priority) */
  cliOverrides?: RuntimeConfigPatch;
  /** Skip loading user config file */
  skipUserConfig?: boolean;
  /** Skip loading discovered and explicit project runtime config files. */
  skipProjectConfig?: boolean;
  /** Optional logger factory for tests or embedding runtimes. Defaults to the node JSONL logger. */
  loggerFactory?: LoggerFactory;
}

export interface ConfigResult {
  configPort: ConfigPort;
  config: RuntimeConfig;
  /** Redacted provenance captured by the startup config owner; absent for older embedding clients. */
  provenance?: ConfigProvenanceReport;
  sources: {
    user: {
      diagnostics: LoadedConfig["diagnostics"];
      path: string;
      loaded: boolean;
      hasMcpServers: boolean;
      hasUiLocale: boolean;
      hasUiTheme: boolean;
      mcpServerNames: string[];
      /** The user scope's MCP server declarations, as written (`.orvlet` or `.agents/mcp.json`). */
      mcpServers: Record<string, McpServerConfig>;
      /** The user's MCP tool hooks (specs/hooks.md); never read from a project file. */
      mcpToolHooks?: McpToolHooksConfig;
      /** `mcp.autoBackgroundMs` of the user file (ledger row 1794). */
      mcpAutoBackgroundMs?: number;
    };
    project: {
      diagnostics: LoadedConfig["diagnostics"];
      path: string | undefined;
      paths: string[];
      loaded: boolean;
      hasUiLocale: boolean;
      hasUiTheme: boolean;
      hasMcpServers: boolean;
      mcpServerNames: string[];
      /**
       * The project scope's MCP server declarations (every project `.orvlet` file from the
       * repository root down, or the workspace's `.agents/mcp.json`). A server of this scope starts
       * only in a trusted folder and with the user's approval (specs/tool-approvals.md, "Project MCP
       * servers"); the agent's gate reads these, whatever list it is handed.
       */
      mcpServers: Record<string, McpServerConfig>;
      uiLocalePath: string | undefined;
      uiThemePath: string | undefined;
      workspaceHookSnapshot?: WorkspaceHookBundleSnapshot;
      /**
       * Request for review and "in review" toggle are both guided by runtimeRoot (the former
       * uses the whole default/user/project/env/cli layer; the latter reads only the runtimeConfig.hooks layer).
       * If they differ, they have different bundleDigest, so the toggle is wrongly judged as
       * workspace_hooks_snapshot_mismatch. Export the runtimeRoot actually used here so
       * downstream can reuse the same value and make coherence a structural constraint rather than a coincidence.
       */
      workspaceHookRuntimeRoot?: WorkspaceHookRuntimeRoot;
    };
    plugins: PluginConfigSources;
    mcp: {
      serverSources: Record<string, McpServerConfigSource>;
    };
    env: boolean;
    cli: boolean;
  };
}

export type OptionalPathLoadedConfig = Omit<LoadedConfig, "path"> & {
  path: string | undefined;
};

export type McpServerConfigSource = "system" | "project" | "user" | "env" | "cli";
export type PluginConfigScope = "user" | "workspace";

export interface PluginConfigSources {
  dirs: {
    user: string[];
    workspace: string[];
  };
  enabled: Record<string, PluginConfigScope>;
  marketplaces: Record<string, PluginConfigScope>;
  options: Record<string, Record<string, PluginConfigScope>>;
  paths: {
    user: string;
    workspace: string | undefined;
  };
}
