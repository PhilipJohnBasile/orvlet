import { limitsToForm, formToLimits, validateLimits, type McpLimitsForm } from "./mcpServerLimitsForm.js";
import {
  parseMcpServerSandbox,
  readMcpOAuthSignInConsent,
  type McpPresetServerDraft,
  type McpServerConfig,
  type McpServerSandbox,
  type OrvletMcpServer,
} from "@orvlet/shared";

export const MCP_SECTIONS = ["orvletagentmcp"] as const;

export type ServerScope = (typeof MCP_SECTIONS)[number];
export type ConfigStorageLevel = "user" | "workspace";
export type McpEditorMode = "form" | "json";

export interface FormState extends McpLimitsForm {
  name: string;
  scope: ServerScope;
  storageLevel: ConfigStorageLevel;
  type: "stdio" | "http" | "sse" | "streamableHttp";
  command: string;
  args: string;
  env: string;
  url: string;
  headers: string;
  timeoutMs: string;
  oauth?: string;
  protocolVersion: string;
  /** Per-server command sandbox (specs/mcp-sandbox.md); "" means none. stdio only. */
  sandboxMode: "" | "read-only" | "workspace-write";
  sandboxNetwork: boolean;
  /** Writable folders, one absolute path per line. */
  sandboxFolders: string;
}

export const EMPTY_FORM: FormState = {
  name: "",
  scope: "orvletagentmcp",
  storageLevel: "user",
  type: "stdio",
  command: "",
  args: "",
  env: "",
  url: "",
  headers: "",
  timeoutMs: "",
  oauth: "",
  protocolVersion: "",
  sandboxMode: "",
  sandboxNetwork: false,
  sandboxFolders: "",
};

function sandboxToForm(value: unknown): Pick<FormState, "sandboxMode" | "sandboxNetwork" | "sandboxFolders"> {
  const sandbox = parseMcpServerSandbox(value);
  return {
    sandboxMode: sandbox?.mode ?? "",
    sandboxNetwork: sandbox?.network === "on",
    sandboxFolders: (sandbox?.writableFolders ?? []).join("\n"),
  };
}

function formToSandbox(form: FormState): McpServerSandbox | undefined {
  if (!form.sandboxMode) return undefined;
  const folders = form.sandboxFolders
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  return {
    mode: form.sandboxMode,
    network: form.sandboxNetwork ? "on" : "off",
    ...(folders.length ? { writableFolders: folders } : {}),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Prefill for a new server from an MCP Registry, Bonjour or preset draft; the user still reviews and
 * saves it. A preset draft's OAuth settings (with `signInConsent: "ask"`, specs/mcp-presets.md) are
 * kept in the form's hidden OAuth field and saved with the server.
 */
export function registryDraftToForm(draft: McpPresetServerDraft): Partial<FormState> {
  return {
    name: draft.name,
    type: draft.type,
    command: draft.command ?? "",
    args: (draft.args ?? []).join(" "),
    env: draft.env ? JSON.stringify(draft.env, null, 2) : "",
    url: draft.url ?? "",
    headers: draft.headers ? JSON.stringify(draft.headers, null, 2) : "",
    ...(draft.oauth ? { oauth: JSON.stringify(draft.oauth, null, 2) } : {}),
  };
}

/**
 * Settings → MCP "Allow sign-in" (specs/mcp-oauth-storage.md, "Sign-in consent"). The consent is read
 * the way the agent reads it, so a hand-typed value that the agent treats as "ask" (for example
 * `"Ask"`) still offers Allow sign-in instead of leaving the server stuck.
 */
export function canAllowMcpSignIn(server: OrvletMcpServer): boolean {
  const oauth = server.config.oauth as { type?: string } | undefined;
  const editable = !server.location || server.location.source === "orvlet";
  return (
    editable &&
    server.enabled &&
    server.failureKind === "oauth_consent_required" &&
    oauth?.type === "authorization_code" &&
    readMcpOAuthSignInConsent(oauth) === "ask"
  );
}

/** The same server configuration with the user's sign-in consent recorded. */
export function withMcpSignInConsentAllowed(config: McpServerConfig): McpServerConfig {
  const oauth = config.oauth;
  if (oauth?.type !== "authorization_code") return config;
  return { ...config, oauth: { ...oauth, signInConsent: "allowed" } };
}

/**
 * The same server configuration with "Expose anyway" recorded for one flagged tool definition, or
 * removed when `definitionHash` is null (specs/prompt-injection-warnings.md, "MCP tool definitions").
 */
export function withExposedFlaggedTool(
  config: McpServerConfig,
  toolName: string,
  definitionHash: string | null,
): McpServerConfig {
  const current =
    config.exposeFlaggedTools && typeof config.exposeFlaggedTools === "object" && !Array.isArray(config.exposeFlaggedTools)
      ? { ...(config.exposeFlaggedTools as Record<string, string>) }
      : {};
  if (definitionHash === null) delete current[toolName];
  else current[toolName] = definitionHash;
  const { exposeFlaggedTools: _previous, ...rest } = config;
  return Object.keys(current).length > 0 ? { ...rest, exposeFlaggedTools: current } : rest;
}

/**
 * The same server configuration with the user's always-load choice for one tool
 * (specs/mcp-always-loaded-tools.md): `true` or `false` is stored, `null` removes the choice.
 */
export function withAlwaysLoadTool(
  config: McpServerConfig,
  toolName: string,
  alwaysLoad: boolean | null,
): McpServerConfig {
  const current =
    config.alwaysLoadTools && typeof config.alwaysLoadTools === "object" && !Array.isArray(config.alwaysLoadTools)
      ? { ...(config.alwaysLoadTools as Record<string, boolean>) }
      : {};
  if (alwaysLoad === null) delete current[toolName];
  else current[toolName] = alwaysLoad;
  const { alwaysLoadTools: _previous, ...rest } = config;
  return Object.keys(current).length > 0 ? { ...rest, alwaysLoadTools: current } : rest;
}

export function serverToForm(server: OrvletMcpServer): FormState {
  const cfg = server.config;
  let type: FormState["type"];
  if (cfg.type === "sse") {
    type = "sse";
  } else if (cfg.type === "streamableHttp") {
    type = "streamableHttp";
  } else if (cfg.command) {
    type = "stdio";
  } else {
    type = "http";
  }
  return {
    name: server.name,
    scope: "orvletagentmcp",
    storageLevel: server.scope === "workspace" ? "workspace" : "user",
    type,
    command: cfg.command ?? "",
    args: (cfg.args ?? []).join(" "),
    env: cfg.env ? JSON.stringify(cfg.env, null, 2) : "",
    url: cfg.url ?? "",
    headers: cfg.headers ? JSON.stringify(cfg.headers, null, 2) : "",
    timeoutMs: typeof cfg.timeoutMs === "number" ? String(cfg.timeoutMs) : "",
    oauth: isRecord(cfg.oauth) ? JSON.stringify(cfg.oauth, null, 2) : "",
    // Invalid values are not set (equivalent to auto), and isMcpProtocolVersion is part of the shared DTO.
    // Discard silently; otherwise an accidental value in config would let the protocol version drop to an empty display.
    protocolVersion: isMcpProtocolVersion(cfg.protocolVersion) ? cfg.protocolVersion : "",
    ...sandboxToForm(cfg.sandbox),
    ...limitsToForm(cfg),
  };
}

export function formToConfig(form: FormState): McpServerConfig {
  const timeoutMs = parseTimeoutMs(form.timeoutMs);
  const limits = formToLimits(form);
  if (form.type === "stdio") {
    let env: Record<string, string> | undefined;
    if (form.env.trim()) {
      try {
        env = JSON.parse(form.env) as Record<string, string>;
      } catch {
        // Ignore invalid JSON until save-time validation.
      }
    }

    return {
      type: "stdio",
      ...limits,
      command: form.command,
      args: form.args.trim() ? form.args.trim().split(/\s+/) : [],
      env,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      ...(form.protocolVersion
        ? { protocolVersion: form.protocolVersion as McpServerConfig["protocolVersion"] }
        : {}),
      ...(formToSandbox(form) ? { sandbox: formToSandbox(form) } : {}),
    };
  }

  let headers: Record<string, string> | undefined;
  if (form.headers.trim()) {
    try {
      headers = JSON.parse(form.headers) as Record<string, string>;
    } catch {
      // ignore invalid json until save validation
    }
  }

  let oauth: McpServerConfig["oauth"] | undefined;
  if (form.oauth?.trim()) {
    try {
      oauth = JSON.parse(form.oauth) as McpServerConfig["oauth"];
    } catch {
      // ignore invalid json until save validation
    }
  }

  return {
    type: form.type,
    ...limits,
    url: form.url,
    headers,
    ...(oauth !== undefined ? { oauth } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(form.protocolVersion
      ? { protocolVersion: form.protocolVersion as McpServerConfig["protocolVersion"] }
      : {}),
  };
}

function parseTimeoutMs(value: string): number | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : undefined;
}

export function formToJsonDraft(form: FormState): string {
  const fallbackName = form.name.trim() || "my-mcp-server";
  return JSON.stringify({ [fallbackName]: formToConfig(form) }, null, 2);
}

export function jsonDraftToForm(jsonText: string, fallback: FormState): FormState {
  const parsed = JSON.parse(jsonText) as unknown;

  let serverName = fallback.name.trim();
  let serverConfig: unknown = parsed;

  if (isRecord(parsed) && isRecord(parsed.mcpServers)) {
    const entries = Object.entries(parsed.mcpServers).filter(([, value]) => isRecord(value));
    if (entries.length !== 1) {
      throw new Error("The JSON lists more than one server under \"mcpServers\". Edit one server at a time.");
    }
    const [singleName, singleConfig] = entries[0]!;
    serverName = singleName;
    serverConfig = singleConfig;
  } else if (isRecord(parsed)) {
    const entries = Object.entries(parsed).filter(([, value]) => isRecord(value));
    if (
      entries.length === 1 &&
      !("type" in parsed) &&
      !("command" in parsed) &&
      !("url" in parsed)
    ) {
      const [singleName, singleConfig] = entries[0]!;
      serverName = singleName;
      serverConfig = singleConfig;
    }
  }

  if (!isRecord(serverConfig)) {
    throw new Error(
      'The JSON is not an MCP server configuration. Paste one object with a "command" or "url" field, or { "name": { ... } }.',
    );
  }

  if (!serverName) {
    throw new Error(
      'The JSON does not name the server. Wrap it as { "server-name": { ... } } or fill in the name field.',
    );
  }

  validateLimits(serverConfig);
  const normalizedConfig = serverConfig as McpServerConfig;
  let normalizedType: FormState["type"];
  if (normalizedConfig.type === "sse") {
    normalizedType = "sse";
  } else if (normalizedConfig.type === "streamableHttp") {
    normalizedType = "streamableHttp";
  } else if (normalizedConfig.command) {
    normalizedType = "stdio";
  } else {
    normalizedType = "http";
  }

  return {
    name: serverName,
    scope: fallback.scope,
    storageLevel: fallback.storageLevel,
    type: normalizedType,
    command: normalizedConfig.command ?? "",
    args: Array.isArray(normalizedConfig.args) ? normalizedConfig.args.join(" ") : "",
    env: normalizedConfig.env ? JSON.stringify(normalizedConfig.env, null, 2) : "",
    url: normalizedConfig.url ?? "",
    headers: normalizedConfig.headers ? JSON.stringify(normalizedConfig.headers, null, 2) : "",
    // The JSON model is first converted to FormState; timeoutMs must be retained,
    // Otherwise, the timeout configuration attached by the user to the MCP tool will be swallowed by the form save path.
    timeoutMs:
      typeof normalizedConfig.timeoutMs === "number" ? String(normalizedConfig.timeoutMs) : "",
    // The JSON model has no OAuth form controls, but storage will continue to go through FormState;
    // Reserved OAuth must be hidden, to avoid MCP authorized by Notion being preserved as bare.
    oauth: isRecord(normalizedConfig.oauth) ? JSON.stringify(normalizedConfig.oauth, null, 2) : "",
    // The manually configured protocolVersion compatibility switch must also be retained; otherwise, after the UI editor is saved
    // it will be bound to the form, and unmarked legacy server compatibility will silently revert to auto.
    // Invalid values are also unset, so configuration errors that can be detected immediately are not left to the connection phase.
    protocolVersion: isMcpProtocolVersion(normalizedConfig.protocolVersion)
      ? normalizedConfig.protocolVersion
      : "",
    ...sandboxToForm(normalizedConfig.sandbox),
    ...limitsToForm(normalizedConfig),
  };
}

// and the isMcpProtocolVersion guard in convertToOrvletAgentMcpServer of the shared layer keeps the same meaning:
// Invalid values are not set in the UI (equivalent to auto), and are not left to the connection phase.
function isMcpProtocolVersion(value: unknown): value is "legacy" | "auto" | "2026-07-28" {
  return value === "legacy" || value === "auto" || value === "2026-07-28";
}
