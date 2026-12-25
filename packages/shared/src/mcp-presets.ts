/**
 * User-owned MCP connection presets (specs/mcp-presets.md): the preset file formats, their runtime
 * validation, the removal of secret-looking values, and the mapping from a saved preset to an MCP
 * server form draft. Pure: no file, network or clock access. Orvlet ships no presets.
 */
import { z } from "zod";
import {
  getMcpServerRequestHeaders,
  readMcpOAuthSignInConsent,
  type McpAuthorizationCodeOAuthConfig,
  type McpServerConfig,
} from "./mcp.js";
import { toMcpRegistryDraftName, type McpRegistryServerDraft } from "./mcp-registry.js";
import { scrubServerUrl, stripSecretArgs, stripSecretEnv, stripSecretHeaders } from "./mcp-preset-secrets.js";
import {
  MCP_PRESET_FILE_MAX_ENTRIES,
  MCP_PRESET_FILE_VERSION,
  MCP_PRESET_OAUTH_CLIENT_SECRET_INPUT,
  type McpPreset,
  type McpPresetCandidate,
  type McpPresetDeclaredSource,
  type McpPresetOrigin,
  type McpPresetRejectedEntry,
  type McpPresetServer,
  type ParsedMcpPresetFile,
} from "./mcp-preset-types.js";

export * from "./mcp-preset-types.js";

const MAX_TEXT = 8192;
const MAX_ARGS = 256;
const MAX_RECORD_ENTRIES = 128;

const text = z.string().max(MAX_TEXT);
const stringRecord = z
  .record(z.string().max(256), text)
  .refine((record) => Object.keys(record).length <= MAX_RECORD_ENTRIES, {
    message: `at most ${MAX_RECORD_ENTRIES} entries`,
  });

const orvletFileSchema = z.object({
  orvletMcpPresets: z.literal(MCP_PRESET_FILE_VERSION),
  source: z.object({ name: z.string().max(200).optional(), url: z.string().max(2048).optional() }).optional(),
  presets: z.array(z.unknown()),
});
const orvletEntrySchema = z.object({
  name: z.string().trim().min(1).max(200),
  title: z.string().max(200).optional(),
  description: z.string().max(2000).optional(),
  server: z.unknown(),
});
const mcpServersFileSchema = z.object({ mcpServers: z.record(z.string().max(200), z.unknown()) });

const rawServerSchema = z
  .object({
    type: z.string().max(64).optional(),
    command: text.optional(),
    args: z.array(text).max(MAX_ARGS).optional(),
    env: stringRecord.optional(),
    url: text.optional(),
    headers: stringRecord.optional(),
    http_headers: stringRecord.optional(),
    oauth: z.unknown().optional(),
  })
  .passthrough();
const KNOWN_SERVER_FIELDS = new Set(["type", "command", "args", "env", "url", "headers", "http_headers", "oauth"]);

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

class PresetEntryError extends Error {}

function resolveType(raw: z.infer<typeof rawServerSchema>): McpPresetServer["type"] {
  const type = raw.type?.trim();
  if (!type) {
    if (raw.command?.trim()) return "stdio";
    if (raw.url?.trim()) return "http";
    throw new PresetEntryError("The entry has no command or URL.");
  }
  if (type === "stdio") return "stdio";
  if (type === "http" || type === "streamable-http" || type === "streamableHttp") return "http";
  if (type === "sse") return "sse";
  throw new PresetEntryError(`Transport “${type}” is not supported.`);
}

function checkUrl(value: string | undefined, secrets: string[]): string {
  const raw = value?.trim();
  if (!raw) throw new PresetEntryError("A URL server needs a URL.");
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new PresetEntryError("The URL is not valid.");
  }
  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) {
    throw new PresetEntryError("Only https:// URLs, or http:// on this Mac, are accepted.");
  }
  if (url.username || url.password) throw new PresetEntryError("The URL contains a user name or password.");
  // Secret-named query and fragment parameters are emptied as written; a token in the path is replaced.
  return scrubServerUrl(raw, secrets);
}

function readOAuth(
  value: unknown,
  secrets: string[],
  warnings: string[],
): McpPresetServer["oauth"] | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new PresetEntryError("The OAuth settings are not an object.");
  }
  const record = value as Record<string, unknown>;
  if (record.type === "client_credentials") {
    throw new PresetEntryError("Client-credentials OAuth needs a stored secret and cannot be a preset.");
  }
  if (record.type !== "authorization_code") throw new PresetEntryError("This OAuth type is not supported.");
  const oauth: NonNullable<McpPresetServer["oauth"]> = {};
  for (const [key, field] of Object.entries(record)) {
    if (key === "type") continue;
    if (key === "clientSecret") {
      secrets.push(MCP_PRESET_OAUTH_CLIENT_SECRET_INPUT);
      continue;
    }
    if (key === "signInConsent") {
      warnings.push("The file's sign-in consent was ignored; Orvlet asks you before any sign-in.");
      continue;
    }
    if (key === "clientId" || key === "clientName" || key === "scope" || key === "redirectPath") {
      if (typeof field !== "string" || field.length > MAX_TEXT) {
        throw new PresetEntryError(`OAuth ${key} must be text.`);
      }
      if (field.trim()) oauth[key] = field.trim();
      continue;
    }
    warnings.push(`Ignored OAuth field “${key}”.`);
  }
  return oauth;
}

function readServer(value: unknown): { server: McpPresetServer; secretInputs: string[]; warnings: string[] } {
  const parsed = rawServerSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new PresetEntryError(
      `The server settings are not valid${issue?.path.length ? ` (${issue.path.join(".")})` : ""}.`,
    );
  }
  const raw = parsed.data;
  const secretInputs: string[] = [];
  const warnings = Object.keys(raw)
    .filter((key) => !KNOWN_SERVER_FIELDS.has(key))
    .map((key) => `Ignored field “${key}”.`);
  const type = resolveType(raw);
  if (type === "stdio") {
    const command = raw.command?.trim();
    if (!command) throw new PresetEntryError("A command server needs a command.");
    if (raw.url || raw.headers || raw.http_headers || raw.oauth !== undefined) {
      warnings.push("URL, header and OAuth fields of a command server were ignored.");
    }
    const args = stripSecretArgs(raw.args, secretInputs);
    const env = stripSecretEnv(raw.env, secretInputs);
    return {
      server: { type, command, ...(args?.length ? { args } : {}), ...(env ? { env } : {}) },
      secretInputs: [...new Set(secretInputs)],
      warnings,
    };
  }
  const url = checkUrl(raw.url, secretInputs);
  if (raw.command || raw.args || raw.env) warnings.push("Command fields of a URL server were ignored.");
  const headers = stripSecretHeaders({ ...raw.http_headers, ...raw.headers }, secretInputs);
  const oauth = readOAuth(raw.oauth, secretInputs, warnings);
  return {
    server: { type, url, ...(headers ? { headers } : {}), ...(oauth ? { oauth } : {}) },
    secretInputs: [...new Set(secretInputs)],
    warnings,
  };
}

function readEntry(
  key: string,
  server: unknown,
  meta: { title?: string; description?: string },
): Omit<McpPresetCandidate, "savedPresetId"> {
  const read = readServer(server);
  const name = toMcpRegistryDraftName(key);
  const title = meta.title?.trim() || (name !== key ? key : undefined);
  const description = meta.description?.trim();
  return { key, name, ...(title ? { title } : {}), ...(description ? { description } : {}), ...read };
}

function readDeclaredSource(
  source: z.infer<typeof orvletFileSchema>["source"],
): McpPresetDeclaredSource | undefined {
  if (!source) return undefined;
  const name = source.name?.trim();
  const url = source.url?.trim().startsWith("https://") ? source.url.trim() : undefined;
  return name || url ? { ...(name ? { name } : {}), ...(url ? { url } : {}) } : undefined;
}

function collect(
  entries: Array<{ key: string; build: () => Omit<McpPresetCandidate, "savedPresetId"> }>,
): Pick<ParsedMcpPresetFile, "candidates" | "rejected"> {
  const candidates: ParsedMcpPresetFile["candidates"] = [];
  const rejected: McpPresetRejectedEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    if (seen.has(entry.key)) {
      rejected.push({ key: entry.key, reason: "Another entry in this file has the same name." });
      continue;
    }
    seen.add(entry.key);
    try {
      candidates.push(entry.build());
    } catch (error) {
      if (!(error instanceof PresetEntryError)) throw error;
      rejected.push({ key: entry.key, reason: error.message });
    }
  }
  return { candidates, rejected };
}

/** Parses a preset file's text. Throws for a file that is not a preset file at all. */
export function parseMcpPresetFile(fileText: string): ParsedMcpPresetFile {
  let json: unknown;
  try {
    json = JSON.parse(fileText) as unknown;
  } catch {
    throw new Error("The preset file is not valid JSON.");
  }
  const orvlet = orvletFileSchema.safeParse(json);
  if (orvlet.success) {
    if (orvlet.data.presets.length > MCP_PRESET_FILE_MAX_ENTRIES) {
      throw new Error(`The preset file has more than ${MCP_PRESET_FILE_MAX_ENTRIES} entries.`);
    }
    const declaredSource = readDeclaredSource(orvlet.data.source);
    const entries = orvlet.data.presets.map((value, index) => {
      const entry = orvletEntrySchema.safeParse(value);
      const key = entry.success ? entry.data.name : `#${index + 1}`;
      return {
        key,
        build: () => {
          if (!entry.success) throw new PresetEntryError("The entry needs a name and server settings.");
          return readEntry(key, entry.data.server, entry.data);
        },
      };
    });
    return { format: "orvlet", ...(declaredSource ? { declaredSource } : {}), ...collect(entries) };
  }
  const servers = mcpServersFileSchema.safeParse(json);
  if (servers.success) {
    const entries = Object.entries(servers.data.mcpServers);
    if (entries.length > MCP_PRESET_FILE_MAX_ENTRIES) {
      throw new Error(`The preset file has more than ${MCP_PRESET_FILE_MAX_ENTRIES} entries.`);
    }
    return {
      format: "mcpServers",
      ...collect(entries.map(([key, value]) => ({ key, build: () => readEntry(key, value, {}) }))),
    };
  }
  throw new Error(
    "This is not an MCP preset file. Use an Orvlet preset file or a JSON file with an “mcpServers” object.",
  );
}

/** An MCP server form draft from a preset; the oauth field carries the sign-in consent request. */
export interface McpPresetServerDraft extends McpRegistryServerDraft {
  oauth?: McpAuthorizationCodeOAuthConfig;
}

function hasAuthorizationHeader(headers: Record<string, string> | undefined): boolean {
  return Object.keys(headers ?? {}).some((name) => name.toLowerCase() === "authorization");
}

/**
 * The sign-in consent rule of a server created from a preset (specs/mcp-presets.md), applied to the
 * configuration that is actually saved, not only to the form draft: whatever the user changed in the
 * form, a URL server that would sign in with an authorization-code flow asks first. That is a server
 * with authorization-code OAuth settings, or without OAuth settings and without a fixed
 * `Authorization` header (the agent's default). A consent the user typed (`"allowed"`) is kept; an
 * unrecognized value becomes `"ask"`; client-credentials settings and command servers are unchanged.
 */
export function withMcpPresetSignInConsent<T extends McpServerConfig>(config: T): T {
  if (config.type === "stdio" || (!config.url && config.command)) return config;
  const oauth: unknown = config.oauth;
  const record = typeof oauth === "object" && oauth !== null && !Array.isArray(oauth) ? (oauth as Record<string, unknown>) : undefined;
  if (record?.type === "client_credentials") return config;
  if (record?.type === "authorization_code") {
    if (readMcpOAuthSignInConsent(record) === "allowed") return config;
    return { ...config, oauth: { ...record, signInConsent: "ask" } } as T;
  }
  // No OAuth settings, or settings the agent cannot use and drops: the agent's default sign-in
  // applies unless a fixed Authorization header is sent.
  if (hasAuthorizationHeader(getMcpServerRequestHeaders(config))) return config;
  return { ...config, oauth: { type: "authorization_code", signInConsent: "ask" } } as T;
}

/**
 * Maps a preset to the new-server form. A URL server that may sign in with OAuth asks for consent
 * first (`signInConsent: "ask"`); nothing here grants it. The same rule is applied again when the
 * form is saved (`withMcpPresetSignInConsent`).
 */
export function mcpPresetToServerDraft(
  preset: Pick<McpPreset, "name" | "title" | "server" | "secretInputs">,
): McpPresetServerDraft {
  const { server } = preset;
  const base = {
    key: "preset",
    label: preset.title ?? preset.name,
    name: preset.name,
    requiredInputs: [...preset.secretInputs],
    secretInputs: [...preset.secretInputs],
  };
  if (server.type === "stdio") {
    return {
      ...base,
      type: "stdio",
      command: server.command ?? "",
      ...(server.args ? { args: [...server.args] } : {}),
      ...(server.env ? { env: { ...server.env } } : {}),
    };
  }
  const { oauth } = withMcpPresetSignInConsent({
    type: server.type,
    url: server.url ?? "",
    ...(server.headers ? { headers: server.headers } : {}),
    ...(server.oauth ? { oauth: { type: "authorization_code" as const, ...server.oauth } } : {}),
  });
  return {
    ...base,
    type: server.type,
    url: server.url ?? "",
    ...(server.headers ? { headers: { ...server.headers } } : {}),
    ...(oauth?.type === "authorization_code" ? { oauth } : {}),
  };
}

/** One line of provenance, e.g. "From team.json · SHA-256 1a2b3c4d5e6f · imported 2026-10-08". */
export function formatMcpPresetOrigin(origin: McpPresetOrigin): string {
  const parts = [
    `From ${origin.fileName}`,
    `SHA-256 ${origin.sha256.slice(0, 12)}`,
    `imported ${origin.importedAt.slice(0, 10)}`,
  ];
  if (origin.entryName) parts.push(`entry “${origin.entryName}”`);
  return parts.join(" · ");
}
