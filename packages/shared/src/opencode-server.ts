/**
 * OpenCode's existing HTTP server (row 3114; specs/external-agents.md, "OpenCode's existing
 * server"). Pure data and rules shared by the Host service, the Settings card and tests. Nothing
 * here performs I/O, starts a server or contacts an endpoint.
 */
import { z } from "zod";
import { openCodeServerUsageLimitsSchema } from "./opencode-usage-limits.js";

export {
  openCodeServerUsageLimitsSchema,
  openCodeServerUsageLimitWindowSchema,
  parseOpenCodeUsageLimitsResponse,
  type OpenCodeServerUsageLimits,
  type OpenCodeServerUsageLimitWindow,
} from "./opencode-usage-limits.js";

/** The oldest OpenCode release Orvlet accepts. */
export const OPENCODE_SERVER_MIN_VERSION = "1.14.19";
export const OPENCODE_SERVER_DEFAULT_USERNAME = "opencode";
/** One explicit user action uses one bounded request per endpoint and no retry. */
export const OPENCODE_SERVER_TIMEOUT_MS = 10_000;
/** Shared by the Host stream fence and reverse stdio long-poll. */
export const OPENCODE_TASK_STREAM_LIFETIME_MS = 30 * 60_000;
export const OPENCODE_TASK_STREAM_SETTLEMENT_MS = 10_000;
export const OPENCODE_TASK_OPERATION_TIMEOUT_MS = 190_000;
export const OPENCODE_SERVER_MAX_URL_CHARS = 2_048;
/**
 * OS-backed credential-store key: `opencode-server:<agent id>:<encoded origin>`. Scoping the value to
 * the origin means changing the URL never reuses a password at a different host.
 */
export const OPENCODE_SERVER_CREDENTIAL_PREFIX = "opencode-server:";

export const OPENCODE_SERVER_MAX_PROVIDERS = 200;
export const OPENCODE_SERVER_MAX_MODELS = 20_000;
export const OPENCODE_SERVER_MAX_COMMANDS = 2_000;
export const OPENCODE_SERVER_MAX_SKILLS = 2_000;
export const OPENCODE_SERVER_MAX_AGENTS = 200;

export type OpenCodeServerLine = "1" | "2";
export type OpenCodeServerSupport = "supported" | "limited" | "unsupported" | "unverified";

export interface OpenCodeServerUrlCheck {
  readonly ok: boolean;
  /** English refusal (empty when ok). Never contains the input beyond its host. */
  readonly message: string;
  /** Origin plus path, no trailing slash. Only set when ok. */
  readonly normalized?: string;
  /** The endpoint is plain HTTP to something other than loopback. Shown as a warning. */
  readonly insecureTransport?: boolean;
}

function loopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  if (host === "localhost" || host === "[::1]" || host === "::1" || host === "[0:0:0:0:0:0:0:1]") return true;
  if (!host.startsWith("127.")) return false;
  const parts = host.split(".");
  return parts.length === 4 && parts.every((part) => /^\d{1,3}$/u.test(part) && Number(part) <= 255);
}

function refuse(message: string): OpenCodeServerUrlCheck {
  return { ok: false, message };
}

/**
 * Accepts an absolute `http:`/`https:` OpenCode server URL without user information, query or
 * fragment. The path may carry a reverse-proxy prefix. No DNS lookup happens here.
 */
export function validateOpenCodeServerUrl(raw: string): OpenCodeServerUrlCheck {
  const value = raw.trim();
  if (!value) return refuse("Enter the URL of the running OpenCode server.");
  if (value.length > OPENCODE_SERVER_MAX_URL_CHARS) {
    return refuse(`The server URL is longer than ${OPENCODE_SERVER_MAX_URL_CHARS} characters.`);
  }
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return refuse("That is not a valid URL. Use an address like http://127.0.0.1:4096.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    return refuse(`An OpenCode server URL cannot use the ${url.protocol.replace(/:$/u, "")} scheme.`);
  }
  if (url.username || url.password) {
    return refuse("The URL cannot contain a user name or password; enter the password in its own field.");
  }
  if (url.search || url.hash) {
    return refuse("The server URL cannot contain a query string or fragment.");
  }
  if (!url.hostname) return refuse("The server URL has no host.");
  if (url.hostname === "0.0.0.0") {
    return refuse("0.0.0.0 addresses every interface, not a server to connect to.");
  }
  const pathname = url.pathname.replace(/\/+$/u, "");
  return {
    ok: true,
    message: "",
    normalized: `${url.origin}${pathname}`,
    insecureTransport: url.protocol === "http:" && !loopbackHost(url.hostname),
  };
}

/** The credential-store key for one agent and one server origin. Throws on an invalid URL. */
export function openCodeServerCredentialKey(agentId: string, url: string): string {
  const origin = new URL(url).origin;
  return `${OPENCODE_SERVER_CREDENTIAL_PREFIX}${agentId}:${encodeURIComponent(origin)}`;
}

interface ParsedVersion {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
}

/** Parses `2.2.5`, `v1.14.19` and `1.14.19-beta.1`; returns undefined for anything else. */
export function parseOpenCodeVersion(raw: string): ParsedVersion | undefined {
  const match = /^[vV]?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/u.exec(raw.trim());
  if (!match) return undefined;
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) };
}

function atLeast(version: ParsedVersion, minimum: ParsedVersion): boolean {
  if (version.major !== minimum.major) return version.major > minimum.major;
  if (version.minor !== minimum.minor) return version.minor > minimum.minor;
  return version.patch >= minimum.patch;
}

export interface OpenCodeVersionGate {
  readonly version: string;
  readonly line?: OpenCodeServerLine;
  readonly support: OpenCodeServerSupport;
  /** English text for the card. */
  readonly message: string;
}

/**
 * The version gate: 2.x is supported, 1.x from 1.14.19 is limited support, and anything older or
 * unparsable is refused. The gate never guesses a version from a missing field.
 */
export function classifyOpenCodeServerVersion(raw: string): OpenCodeVersionGate {
  const value = raw.trim();
  if (!value) {
    return {
      version: "",
      support: "unsupported",
      message: "The server did not report a version; 1.14.19 or later is required.",
    };
  }
  const parsed = parseOpenCodeVersion(value);
  if (!parsed) {
    return {
      version: "",
      support: "unsupported",
      message: "The server did not report a valid version; 1.14.19 or later is required.",
    };
  }
  if (parsed.major === 2) {
    return { version: value, line: "2", support: "supported", message: `OpenCode ${value} is supported.` };
  }
  if (parsed.major > 2) return { version: value, support: "unsupported", message: "This OpenCode major version is not supported." };
  const minimum = parseOpenCodeVersion(OPENCODE_SERVER_MIN_VERSION) as ParsedVersion;
  if (parsed.major === 1 && atLeast(parsed, minimum)) {
    return {
      version: value,
      line: "1",
      support: "limited",
      message: `OpenCode ${value} is supported with limited support (1.x).`,
    };
  }
  return {
    version: value,
    support: "unsupported",
    message: `OpenCode ${value} is older than ${OPENCODE_SERVER_MIN_VERSION}; update the server before connecting.`,
  };
}

/** OpenCode's built-in primary agents are `plan` and `build` (official Agents documentation). */
export const OPENCODE_PLAN_AGENT = "plan";
export const OPENCODE_DEFAULT_AGENT = "build";

/** Orvlet's `plan` task mode uses OpenCode's `plan` agent; every other mode uses `build`. */
export function openCodeAgentForMode(mode: string | null | undefined): typeof OPENCODE_PLAN_AGENT | typeof OPENCODE_DEFAULT_AGENT {
  return mode?.trim().toLowerCase() === "plan" ? OPENCODE_PLAN_AGENT : OPENCODE_DEFAULT_AGENT;
}

/** Persisted connection record; the password is never part of it. */
export const openCodeServerSettingsSchema = z
  .object({
    url: z.string().max(OPENCODE_SERVER_MAX_URL_CHARS),
    credentialRef: z.string().max(1_024).optional(),
    version: z.string().max(100).optional(),
    line: z.enum(["1", "2"]).optional(),
    support: z.enum(["supported", "limited", "unsupported"]).optional(),
    checkedAt: z.string().max(40).optional(),
  })
  .strict();
export type OpenCodeServerSettings = z.infer<typeof openCodeServerSettingsSchema>;

export interface OpenCodeServerModel {
  providerId: string;
  providerName: string;
  id: string;
  name: string;
}

export interface OpenCodeServerCommand {
  name: string;
  description: string;
}

export interface OpenCodeServerSkill {
  name: string;
  description: string;
}

export interface OpenCodeServerAgent {
  id: string;
  name: string;
  mode: string;
}

/** Display-only result of one explicit refresh; never a second source of truth. */
export interface OpenCodeServerCatalog {
  version: string;
  line: OpenCodeServerLine;
  providers: number;
  models: OpenCodeServerModel[];
  commands: OpenCodeServerCommand[];
  skills: OpenCodeServerSkill[];
  agents: OpenCodeServerAgent[];
  /** The server reported the built-in `plan` and `build` agents the mode mapping uses. */
  planAgentAvailable: boolean;
  buildAgentAvailable: boolean;
  refreshedAt: string;
  /** A cap was reached; counts describe what was kept. */
  truncated: boolean;
}

export interface OpenCodeServerStatus {
  configured: boolean;
  url?: string;
  hasPassword: boolean;
  version?: string;
  line?: OpenCodeServerLine;
  support: OpenCodeServerSupport;
  message: string;
  checkedAt?: string;
  /** Resolved Plan mapping, so the card states the behavior even before a task exists. */
  planAgent: typeof OPENCODE_PLAN_AGENT;
  defaultAgent: typeof OPENCODE_DEFAULT_AGENT;
}

export interface OpenCodeServerView {
  status: OpenCodeServerStatus;
  catalog?: OpenCodeServerCatalog;
  /** Set when the last explicit refresh failed; `catalog` then stays the last successful one. */
  refreshError?: string;
}

/** Counts shown on the card; kept separate from the catalog so a failed refresh can show both. */
export function openCodeServerCatalogCounts(catalog: OpenCodeServerCatalog | undefined): {
  providers: number;
  models: number;
  commands: number;
  skills: number;
  agents: number;
} | undefined {
  if (!catalog) return undefined;
  return {
    providers: catalog.providers,
    models: catalog.models.length,
    commands: catalog.commands.length,
    skills: catalog.skills.length,
    agents: catalog.agents.length,
  };
}

/** Host-private HTTP transport over the existing stdio interaction channel (row 3114). */
export const openCodeTaskTargetSchema = z.object({
  url: z.string().max(2048),
  line: z.enum(["1", "2"]),
  sessionID: z.string().min(1).max(256),
  workspaceKey: z.string().min(1).max(8192),
  directory: z.string().min(1).max(8192),
  remoteSessionId: z.string().max(256).optional(),
});
export type OpenCodeTaskTarget = z.infer<typeof openCodeTaskTargetSchema>;
const transportToken = z.string().min(1).max(256);
export const openCodeTaskCommandSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("connect"), url: z.string().max(2048).optional(), target: openCodeTaskTargetSchema.optional() }),
  z.object({ op: z.literal("prepare"), token: transportToken, agent: z.string().min(1).max(256), model: z.object({ providerID: z.string().min(1).max(256), modelID: z.string().min(1).max(256) }) }),
  z.object({ op: z.literal("prompt"), token: transportToken, messageID: z.string().min(1).max(256), text: z.string().max(1024 * 1024) }),
  z.object({ op: z.literal("next"), token: transportToken }),
  z.object({ op: z.literal("permission"), token: transportToken, requestID: z.string().min(1).max(256), answer: z.enum(["once", "reject"]) }),
  z.object({ op: z.literal("answerQuestion"), token: transportToken, requestID: z.string().min(1).max(256), content: z.record(z.string(), z.union([z.string(), z.number(), z.boolean(), z.array(z.string())])) }),
  z.object({ op: z.literal("rejectQuestion"), token: transportToken, requestID: z.string().min(1).max(256) }),
  z.object({ op: z.literal("usageLimits"), token: transportToken }),
  z.object({ op: z.literal("cancel"), token: transportToken }),
  z.object({ op: z.literal("close"), token: transportToken }),
]);
export type OpenCodeTaskCommand = z.infer<typeof openCodeTaskCommandSchema>;
export const openCodeTaskResponseSchema = z.object({
  token: transportToken.optional(),
  catalog: z.object({ models: z.array(z.object({ providerId: z.string(), id: z.string(), name: z.string() })), agents: z.array(z.object({ id: z.string(), name: z.string(), mode: z.string() })) }).optional(),
  target: openCodeTaskTargetSchema.optional(),
  event: z.unknown().optional(),
  usageLimits: openCodeServerUsageLimitsSchema.optional(),
});
export type OpenCodeTaskResponse = z.infer<typeof openCodeTaskResponseSchema>;
export interface OpenCodeTaskTransport {
  request(command: OpenCodeTaskCommand, signal?: AbortSignal): Promise<OpenCodeTaskResponse>;
}
export const OPENCODE_TASK_METHOD = "interaction/openCodeTask";
export const openCodeTaskRequestSchema = z.object({
  sessionId: z.string().min(1).max(256),
  workspace: z.object({ workspacePath: z.string(), workspaceKey: z.string(), workspaceIdentity: z.string().optional(), remoteSessionId: z.string().optional() }),
  command: openCodeTaskCommandSchema,
});
export type OpenCodeTaskRequest = z.infer<typeof openCodeTaskRequestSchema>;
