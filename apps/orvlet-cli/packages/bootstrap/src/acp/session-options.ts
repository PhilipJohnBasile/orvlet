// Options of the ACP sessions an agent opens (specs/acp.md): what the app factory receives and what a
// plugin reload needs to reopen a session unchanged.
import type { McpServerConfig, PermissionBrokerPort } from "@orvlet/contracts";
import type { HookRegistration } from "@orvlet/core";
import type { AcpInlineConfig } from "./inline-config.js";
import type { AcpIsolation } from "./introspection.js";
import type { AcpSessionProfiles } from "./profiles.js";
import type { AcpMcpServer } from "./protocol.js";
import type { SdkSessionRequest } from "./sdk-agent.js";
import type { AcpApp } from "./session.js";

export interface AcpAppFactoryInput {
  workingDirectory: string;
  /** Present when an existing session is resumed. */
  sessionId?: string;
  permissionBroker: PermissionBrokerPort;
  /** Configured servers plus the client's, when the client passed any. */
  mcpServers?: Record<string, McpServerConfig>;
  /** Profiles requested with `_meta.orvlet` on `session/new` (specs/acp.md, "Profiles"). */
  profiles?: AcpSessionProfiles;
  /** In-code skills and agents of an SDK session (specs/sdk-inline-skills.md); never stored. */
  inline?: AcpInlineConfig;
  /** Isolation requested with `_meta.orvlet.isolation` (specs/sdk-host-control.md, row 1902). */
  isolation?: AcpIsolation;
  /** Hooks the program registered with `_meta.orvlet.hooks` (row 1758); each asks the client. */
  sdkHooks?: HookRegistration[];
  /** A PreToolUse hook's `defer` stops the run at the call (`_meta.orvlet.deferToolDecisions`, row 1828). */
  deferToolDecisions?: boolean;
  /** Extra plugin folders added to this session only (`_orvlet/plugins/reload`); never written to config. */
  extraPluginDirs?: readonly string[];
}

/** A created app plus whether its main-agent profile asks to start in plan mode. */
export type AcpCreatedApp = AcpApp & { startsInPlan?: boolean; workspaceIdentity?: string };

export interface SessionOpenParams {
  cwd: string;
  clientServers: readonly AcpMcpServer[];
  inline?: AcpInlineConfig;
  /** The isolation, hooks and caps the SDK asked for; a plugin reload reopens the session with them. */
  sdk: SdkSessionRequest;
  extraPluginDirs: readonly string[];
}
