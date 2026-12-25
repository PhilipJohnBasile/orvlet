// MCP Port - Model Context Protocol adapter boundary

import type { McpServerSandbox } from "@orvlet/shared/mcp-sandbox";
import type { JsonSchema } from "../model/index.js";
import type { McpServerFailureKind } from "@orvlet/shared";
import type { TraceContext } from "../tracing/tracer.js";
import type {
  McpCompleteRequest,
  McpCompleteResult,
  McpGetPromptRequest,
  McpGetSkillRequest,
  McpGetSkillResult,
  McpListSkillsRequest,
  McpPromptResult,
  McpReadSkillDirectoryRequest,
  McpReadSkillFileRequest,
  McpSkillDirectoryListing,
  McpSkillFile,
  McpSkillListing,
} from "./mcp-skills.port.js";

export * from "./mcp-skills.port.js";


export type McpServerTransportType = "stdio" | "http" | "sse";
export type McpProtocolVersion = "legacy" | "auto" | "2026-07-28";
export type McpServerIsolation = "session" | "workspace";

/** Public MCP configuration testing is completed by the host adding the operation timestamp source. */
export interface McpServerRuntimeSource {
  kind: "builtin" | "plugin";
}

export interface McpServerConfigBase {
  enabled?: boolean;
  isolation?: McpServerIsolation;
  protocolVersion?: McpProtocolVersion;
  /** Only host-generated fields are used; the public configuration schema rejects this field. */
  source?: McpServerRuntimeSource;
  timeoutMs?: number;
  /** Allow list of the server's own tool names; only these are exposed (specs/mcp-tool-filters-and-timeouts.md). */
  enabledTools?: string[];
  /** Deny list of the server's own tool names; wins over `enabledTools`. */
  disabledTools?: string[];
  /**
   * Host-generated: static tool definitions (as `tools/list` returns them). The server is listed from these
   * without starting its process; the first tool call starts it (specs/resident-memory.md).
   */
  deferredTools?: Array<Record<string, unknown>>;
  /** Budget for connecting and listing tools, in ms; replaces `timeoutMs` for startup. */
  startupTimeoutMs?: number;
  /** Budget for one tool call, in ms; replaces `timeoutMs` for calls. */
  toolTimeoutMs?: number;
  /**
   * An optional server never holds up a task's start beyond `startupGraceMs`; its tools appear
   * when it connects (specs/mcp-optional-servers-and-output-limits.md).
   */
  optional?: boolean;
  /** How long the first turn waits for an optional server (0–60,000 ms, default 3,000). */
  startupGraceMs?: number;
  /** Output limit, in estimated tokens, for every tool of this server. */
  maxOutputTokens?: number;
  /** Per-tool output limits by the server's own tool name; wins over `maxOutputTokens`. */
  toolMaxOutputTokens?: Record<string, number>;
  /**
   * "Expose anyway" for tool definitions flagged as possible prompt injection: the server's own
   * tool name to the definition hash the user reviewed (specs/prompt-injection-warnings.md).
   */
  exposeFlaggedTools?: Record<string, string>;
  /**
   * Always-loaded tools (specs/mcp-always-loaded-tools.md): the server's own tool name to the
   * user's choice; `false` overrides the server's `_meta.alwaysLoad` flag.
   */
  alwaysLoadTools?: Record<string, boolean>;
  /**
   * Tools the server declares read-only run without asking; every other tool asks
   * (specs/approval-controls.md, "Read-only MCP tools").
   */
  autoApproveReadOnly?: boolean;
  /** Channels (specs/mcp-channels.md): deliver events the server pushes into a running task. */
  channelEnabled?: boolean;
  /** Senders whose events are delivered; empty delivers nothing, `"*"` allows every sender. */
  channelAllowedSenders?: string[];
  /** Relay task approval prompts to this server (needs the permission capability). */
  channelRelayApprovals?: boolean;
}

export {
  MCP_DEFAULT_STARTUP_GRACE_MS,
  MCP_MAX_OUTPUT_TOKENS,
  MCP_MAX_STARTUP_GRACE_MS,
  MCP_MAX_TOOL_OUTPUT_LIMITS,
  MCP_MIN_OUTPUT_TOKENS,
} from "@orvlet/shared/mcp-server-limits";

export interface McpClientCredentialsOAuthConfig {
  type: "client_credentials";
  clientId: string;
  /** Shared secret for `client_secret_basic` / `client_secret_post`; omit when using `private_key_jwt`. */
  clientSecret?: string;
  /** PEM string or JWK object for `private_key_jwt` (SEP-1046); treated as a secret and never logged. */
  privateKey?: string | Record<string, unknown>;
  /** Signing algorithm for `private_key_jwt` (for example `"RS256"`, `"ES256"`). */
  algorithm?: string;
  /** Optional JWT assertion lifetime in seconds (default 300). */
  jwtLifetimeSeconds?: number;
  /** Expected authorization server issuer URL to bind client credentials (CVE-2026-104850). */
  expectedIssuer?: string;
  clientName?: string;
  scope?: string;
}

export interface McpAuthorizationCodeOAuthConfig {
  type: "authorization_code";
  clientId?: string;
  clientSecret?: string;
  clientName?: string;
  redirectPath?: string;
  scope?: string;
  /**
   * Forward the granted/configured `scope` on `grant_type=refresh_token` requests (SDK 2.4.0
   * `scopeForRefresh`, for strict OIDC / Entra ID authorization servers). Default `false`.
   */
  sendScopeOnRefresh?: boolean;
  /**
   * `"ask"`: no OAuth discovery, dynamic client registration or PKCE sign-in until the user allows it
   * (specs/mcp-oauth-storage.md, "Sign-in consent"). Absent keeps the default behavior.
   */
  signInConsent?: "ask" | "allowed";
  /**
   * HTTPS URL (non-root path) of a Client ID Metadata Document the user hosts. Used as the
   * `client_id` instead of dynamic registration when the authorization server supports it
   * (specs/mcp-oauth-issuer-binding.md). Never defaulted.
   */
  clientMetadataUrl?: string;
}

export type McpOAuthConfig = McpAuthorizationCodeOAuthConfig | McpClientCredentialsOAuthConfig;

export interface McpStdioServerConfig extends McpServerConfigBase {
  type: "stdio";
  command: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Runs the server under the command sandbox with these grants (specs/mcp-sandbox.md). */
  sandbox?: McpServerSandbox;
}

export interface McpHttpServerConfig extends McpServerConfigBase {
  type: "http";
  url: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
}

export interface McpSseServerConfig extends McpServerConfigBase {
  type: "sse";
  url: string;
  headers?: Record<string, string>;
  oauth?: McpOAuthConfig;
}

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig | McpSseServerConfig;

export type McpServerStatusKind =
  | "connecting"
  | "connected"
  | "disabled"
  | "disconnected"
  | "failed"
  | "untrusted";

export interface McpServerStatus {
  status: McpServerStatusKind;
  transport: McpServerTransportType;
  toolCount: number;
  /** Tools the server lists but its allow or deny list hides from the model. */
  hiddenToolCount?: number;
  updatedAt: string;
  error?: string;
  failureKind?: McpServerFailureKind;
  serverRequestId?: string;
  protocolEra?: "legacy" | "modern";
  /**
   * The last 2,000 characters of a failed stdio server's stderr from this attempt, sanitized by the
   * adapter (specs/mcp-fix-with-agent.md).
   */
  stderrTail?: string;
  authorization?: {
    type: "oauth_authorization_code";
    authorizationUrl: string;
    startedAt: string;
  };
}

export interface McpToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export const ORVLET_MCP_ERROR_PRESENTATION_META_KEY = "orvlet/errorPresentation";
export const ORVLET_MCP_ERROR_PRESENTATION_MESSAGE_ONLY = "message-only";
/** Index of the image block from the model's tab.screenshot() in the MCP content. */
export const ORVLET_MCP_BROWSER_SCREENSHOT_CONTENT_INDICES_META_KEY =
  "orvlet/browserScreenshotContentIndices";
/**
 * The bundled server MCP echoes `x-request-id` in the response header; it is attached to failed tool results (the value is a string).
 *
 * It uses the short prefix `orvlet/` rather than `com.orvlet/`: this is not a cross-language agreement — the service is header-rich, and the client
 * reads it and moves it into `_meta`; production and consumption both happen in the client (`com.orvlet/` is reserved for keys produced directly on the Go side,
 * such as `com.orvlet/mcp-unavailable`).
 *
 * Added only when `isError`: this is a disruption clue for humans (take it to check the server logs), and the success path is pure noise.
 */

export interface McpToolDefinitionChange {
  fields: Array<"description" | "title" | "inputSchema">;
  previousHash: string;
  currentHash: string;
}

export interface McpToolDescriptor {
  serverName: string;
  toolName: string;
  name?: string;
  /** The server's display title (`title`, else `annotations.title`); scanned, never sent to the model. */
  title?: string;
  description?: string;
  /**
   * The definition hash of the user's "Expose anyway" for this tool, set by the adapter from the
   * server's configuration (never by the server).
   */
  flaggedDefinitionOverride?: string;
  /**
   * Set by the adapter when this tool's description, title or input schema differs from what was
   * recorded for the server in an earlier session and the user has not re-approved it
   * (specs/mcp-tool-definition-changes.md). Hashes and field names only, never text.
   */
  definitionChange?: McpToolDefinitionChange;
  timeoutMs?: number;
  /** Output limit in estimated tokens, resolved from the server's configuration. */
  maxOutputTokens?: number;
  /** The server's own `_meta.alwaysLoad: true` flag (specs/mcp-always-loaded-tools.md). */
  serverAlwaysLoad?: boolean;
  /** Offered without tool search: the user's choice, else the server's flag; set by the adapter. */
  alwaysLoad?: boolean;
  /**
   * The user chose to run this server's declared read-only tools without asking and this tool is
   * one (`readOnlyHint: true`, not `destructiveHint: true`); set by the adapter, never by the server.
   */
  autoApproveReadOnly?: boolean;
  inputSchema: JsonSchema;
  outputSchema?: JsonSchema;
  annotations?: McpToolAnnotations;
  /** MCP Apps link from the tool's `_meta.ui` (specs/mcp-apps.md); only `ui://` URIs are kept. */
  ui?: McpToolUiMeta;
  /**
   * The command a stdio server runs, set by the adapter from the server's configuration (never by
   * the server). It identifies Orvlet's own helpers whatever the server is called.
   */
  serverCommand?: string;
  /**
   * sha256 of the command with arguments (stdio) or the URL (http, sse) of the server, set by the adapter
   * from the server's configuration (never by the server). An "Always allow" rule is pinned to it, so a
   * rule made for one server never covers another (specs/tool-approvals.md).
   */
  serverFingerprint?: string;
}

export interface McpToolUiMeta {
  resourceUri?: string;
  /** Default `["model", "app"]`; a tool without "model" is never sent to the model. */
  visibility?: Array<"model" | "app">;
}

export interface McpReadResourceRequest {
  serverName: string;
  uri: string;
}

export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
  _meta?: Record<string, unknown>;
}

/** One entry of `resources/list` (specs/mcp-resources.md). */
export interface McpResourceDescriptor {
  serverName: string;
  uri: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
  size?: number;
}

/** One entry of `resources/templates/list`. */
export interface McpResourceTemplateDescriptor {
  serverName: string;
  uriTemplate: string;
  name?: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

export interface McpListResourcesRequest {
  /** One server; omitted lists every connected server that offers resources. */
  serverName?: string;
}

export interface McpResourceListing {
  resources: McpResourceDescriptor[];
  templates: McpResourceTemplateDescriptor[];
  /** Servers that failed to answer; the others are still listed. */
  errors: Array<{ serverName: string; error: string }>;
}

/** One entry of `prompts/list` (specs/mcp-server-mode.md, "MCP tool inspector"). */
export interface McpPromptDescriptor {
  serverName: string;
  name: string;
  title?: string;
  description?: string;
  arguments?: Array<{ name: string; description?: string; required?: boolean }>;
}

export interface McpPromptListing {
  /** The server advertised the `prompts` capability. */
  supported: boolean;
  prompts: McpPromptDescriptor[];
}

export type McpContentBlock = Record<string, unknown>;

export interface McpToolCallResult {
  content: McpContentBlock[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

export interface McpConnectionSnapshot {
  statuses: Record<string, McpServerStatus>;
  tools: McpToolDescriptor[];
}

export interface McpConnectOptions {
  /**
   * The wait limit for the authorization_code OAuth callback.
   * The normal MCP timeoutMs only bounds protocol requests; session startup needs a separate limit for waiting on OAuth authorization.
   */
  oauthAuthorizationTimeoutMs?: number;
  /**
   * Ping both connections before testing their liveness (see McpPort.pingServer); the dead ones are closed.
   * This must be placed in the "user explicitly requests re-detection" call on this page; session startup does not need it.
   * A newly established connection in the pool may be dead.
   */
  revalidate?: boolean;
  signal?: AbortSignal;
  trace?: TraceContext;
  workingDirectory?: string;
  /** Identity isolation for workspaceIdentity; when absent locally, falls back to workingDirectory. */
  workspaceIdentity?: string;
}

export interface McpCallToolRequest {
  serverName: string;
  toolName: string;
  arguments?: Record<string, unknown>;
  trace?: TraceContext;
  /** Call source; this host MCP restriction cannot be inherited by a subagent's capabilities. */
  runtimeScope?: "main" | "subagent";
  /** This request is only for shared-host separation, not for changing MCP tool parameters. */
  workspacePath?: string;
  workspaceIdentity?: string;
  workspaceKey?: string;
  remoteSessionId?: string;
  clientMode?: string;
  deliveryKind?: string;
  turnId?: string;
}

/** An MCP server's form request during a tool call (specs/mcp-elicitation.md). */
export interface McpFormElicitationRequest {
  mode: "form";
  serverName: string;
  /** The server's message, plain text. */
  message: string;
  /** The server's `requestedSchema`, not yet validated. */
  requestedSchema: unknown;
  /** Aborted when the server withdraws the request or the tool call ends. */
  signal: AbortSignal;
  /** When the tool call's deadline passes (epoch ms); the form shows the time left. */
  deadlineAt?: number;
  /** Orvlet's own RequestSecret card (row 3127, Wave 1E): shown as Orvlet asking, not as untrusted server text. */
  presentation?: "secretRequest";
  /** Optional validated sign-in/setup URL for `presentation: "secretRequest"` cards. */
  signInUrl?: string;
  /** Delivery mode shown on `presentation: "secretRequest"` cards. */
  delivery?: "reference" | "file";
  /** Per-field secret masking and placeholder overrides for `presentation: "secretRequest"` cards. */
  secretFieldOverrides?: Readonly<Record<string, { secret: boolean; placeholder?: string }>>;
}

/** An MCP server's out-of-band URL request during a tool call (specs/mcp-elicitation.md). */
export interface McpUrlElicitationRequest {
  mode: "url";
  serverName: string;
  /** The server's message, plain text. */
  message: string;
  /** Absolute URL validated by the adapter before it reaches the user-facing handler. */
  url: string;
  /** Opaque MCP correlation ID; never shown to the model or included in the UI payload. */
  elicitationId: string;
  /** Aborted when the server withdraws the request or the tool call ends. */
  signal: AbortSignal;
  /** When the tool call's deadline passes (epoch ms). */
  deadlineAt?: number;
}

export type McpElicitationRequest = McpFormElicitationRequest | McpUrlElicitationRequest;

export type McpElicitationResult =
  | {
      action: "accept";
      content?: Record<string, string | number | boolean | string[]>;
      /** Secret-provider references (`op://` / `cmd://`) answered on `presentation: "secretRequest"` cards. */
      secretReferences?: Record<string, string>;
    }
  | { action: "decline" }
  | { action: "cancel" };

/** Asks the user of the task that made the call; never answers on the user's behalf. */
export type McpElicitationHandler = (request: McpElicitationRequest) => Promise<McpElicitationResult>;

/** Default hard total limit of one MCP tool call; progress never extends it (specs/mcp-tool-progress.md). */
export const MCP_TOOL_MAX_TOTAL_TIMEOUT_MS = 10 * 60_000;

/** One `notifications/progress` report of a running tool call, validated by the adapter. */
export interface McpToolProgress {
  progress: number;
  total?: number;
  message?: string;
}

export interface McpCallToolOptions {
  signal?: AbortSignal;
  /** Idle timeout: each progress report from the server resets it (specs/mcp-tool-progress.md). */
  timeoutMs?: number;
  /**
   * Hard total limit that progress never extends. Defaults to `MCP_TOOL_MAX_TOTAL_TIMEOUT_MS` and is
   * never shorter than `timeoutMs`.
   */
  maxTotalTimeoutMs?: number;
  /** Receives the server's progress reports for this call. */
  onProgress?: (progress: McpToolProgress) => void;
  /**
   * Answers `elicitation/create` requests the server sends while this call runs. The key groups
   * calls of one task: requests are routed only when every in-flight call of the server shares it.
   */
  elicitation?: { taskKey: string; handler: McpElicitationHandler };
}


/** An event a channel server pushed (specs/mcp-channels.md); the sender passed the allowlist. */
export interface McpChannelEvent {
  serverName: string;
  content: string;
  sender?: string;
  meta: Record<string, string>;
}

/** An approval prompt relayed to channel servers (specs/mcp-channels.md "Approval relay"). */
export interface McpChannelApprovalRequest {
  requestId: string;
  toolName: string;
  description: string;
  inputPreview: string;
}

export interface McpChannelApprovalReply {
  serverName: string;
  behavior: "allow" | "deny";
}

export interface McpPort {
  connectConfiguredServers(
    servers: Record<string, McpServerConfig>,
    options?: McpConnectOptions,
  ): Promise<McpConnectionSnapshot>;
  connectServer(
    name: string,
    config: McpServerConfig,
    options?: McpConnectOptions,
  ): Promise<McpServerStatus>;
  disconnectServer(name: string): Promise<McpServerStatus | undefined>;
  /**
   * Actively detect whether the connection is still alive; return false if the transport has been interrupted.
   * For HTTP/SSE MCP, onclose is not sent when stopped, so status() can remain "connected" for a long time;
   * only an explicit ping can detect this "silent death". Implementation is optional: if not implemented, the caller handles liveness itself.
   */
  pingServer?(name: string, options?: { timeoutMs?: number }): Promise<boolean>;
  status(): Promise<Record<string, McpServerStatus>>;
  /**
   * The configuration each live server of this port was connected with, by name. A port shared by
   * several workspaces uses it so a same-named server of another workspace never lends its status,
   * error or sign-in URL (specs/prompt-suggestions.md, "From connected apps"). Optional.
   */
  liveConfigs?(): Promise<Record<string, McpServerConfig>>;
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(request: McpCallToolRequest, options?: McpCallToolOptions): Promise<McpToolCallResult>;
  /** Connected servers that advertise the `resources` capability (specs/mcp-resources.md). */
  listResourceServers?(): Promise<string[]>;
  /** `resources/list` and `resources/templates/list` on connected servers that offer resources. */
  listResources?(
    request?: McpListResourcesRequest,
    options?: McpCallToolOptions,
  ): Promise<McpResourceListing>;
  /** `resources/read` on one connected server (MCP Apps `ui://` resources, MCP resources). */
  readResource?(
    request: McpReadResourceRequest,
    options?: McpCallToolOptions,
  ): Promise<{ contents: McpResourceContent[] }>;
  /** `prompts/list` on one connected server (the MCP tool inspector); never starts a connection. */
  listPrompts?(
    request: { serverName: string },
    options?: McpCallToolOptions,
  ): Promise<McpPromptListing>;
  /** `prompts/get` on one connected server (specs/mcp-resources.md); never starts a connection. */
  getPrompt?(
    request: McpGetPromptRequest,
    options?: McpCallToolOptions,
  ): Promise<McpPromptResult>;
  /** `completion/complete` on one connected server (specs/mcp-resources.md); never starts a connection. */
  complete?(
    request: McpCompleteRequest,
    options?: McpCallToolOptions,
  ): Promise<McpCompleteResult>;
  /** Connected servers that advertise `io.modelcontextprotocol/skills` (specs/mcp-skills-extension.md). */
  listSkillServers?(): Promise<string[]>;
  /** `skills/list` via SDK `SkillsClient` on one or all skill-capable connected servers. */
  listSkills?(
    request?: McpListSkillsRequest,
    options?: McpCallToolOptions,
  ): Promise<McpSkillListing>;
  /** `skills/get` via SDK `SkillsClient` on one connected server. */
  getSkill?(
    request: McpGetSkillRequest,
    options?: McpCallToolOptions,
  ): Promise<McpGetSkillResult>;
  /** Reads and verifies a skill file (`SKILL.md` or reference) via SDK `SkillsClient.read()`. */
  readSkillFile?(
    request: McpReadSkillFileRequest,
    options?: McpCallToolOptions,
  ): Promise<McpSkillFile>;
  /** Lists direct children of a skill directory via SDK `SkillsClient.readDirectory()`. */
  readSkillDirectory?(
    request: McpReadSkillDirectoryRequest,
    options?: McpCallToolOptions,
  ): Promise<McpSkillDirectoryListing>;
  /**
   * Channel events (specs/mcp-channels.md). The listener receives events of connected servers named in
   * `serverNames` that enabled channels and whose sender passed the allowlist. Returns the unsubscribe.
   */
  subscribeChannelEvents?(
    listener: (event: McpChannelEvent) => void,
    options: { serverNames: readonly string[] },
  ): () => void;
  /**
   * Sends an approval prompt to every connected server that enabled channel approval relay and
   * resolves with the first `allow`/`deny` reply for it, or undefined when no server was asked, the
   * signal aborted or none answered.
   */
  relayChannelApproval?(
    request: McpChannelApprovalRequest,
    options?: { signal?: AbortSignal; serverNames?: readonly string[] },
  ): Promise<McpChannelApprovalReply | undefined>;
  /**
   * The user's re-approval of a held changed definition (specs/mcp-tool-definition-changes.md). It
   * names the definition hash; false when the server's current definition is another one.
   */
  approveToolDefinition?(serverName: string, toolName: string, definitionHash: string): Promise<boolean>;
  close(): Promise<void>;
}
