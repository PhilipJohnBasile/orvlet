// orvlet:// links for sharing (specs/orvlet-links.md): `orvlet://recipe?…` imports a recipe and
// `orvlet://extension/install?…` adds an MCP server. Pure parsing, validation and building. A link
// is untrusted input from any app: every field is validated and size-limited here, shown in full in
// a confirmation sheet, and nothing is saved or run until the user confirms.
import { MCP_BUNDLE_RESERVED_SERVER_NAMES } from "./mcp-bundle.js";
import { isOrvletNewLinkRoute, parseOrvletNewLink, type OrvletNewLink } from "./orvlet-new-link.js";
import { isOrvletSshLinkRoute, parseOrvletSshLink, type OrvletSshLink } from "./orvlet-ssh-link.js";
import { hasUnsafeDisplayCharacters, isForbiddenServerEnvName } from "./server-env-policy.js";
import {
  RECIPE_MAX_FILE_BYTES,
  RECIPE_NAME_PATTERN,
  slugifyRecipeName,
  validateRecipeDefinition,
  type RecipeDefinition,
} from "./recipes.js";

export const ORVLET_LINK_SCHEME = "orvlet:";
/** The longest link accepted, in characters (a recipe link carries its whole file). */
export const ORVLET_LINK_MAX_LENGTH = 96 * 1024;
export const ORVLET_LINK_LIMITS = {
  serverName: 64,
  displayName: 120,
  description: 1_000,
  command: 1_024,
  args: 64,
  arg: 4_096,
  envKeys: 32,
  envDescription: 200,
  url: 2_048,
} as const;

const SERVER_NAME_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/u;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/u;
const BARE_COMMAND_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,127}$/u;
// Control characters (C0 including tab and newlines, DEL and C1) are never valid in a link field.
// eslint-disable-next-line no-control-regex
const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f]/u;
// Environment variables a link may not name: the shared list for every untrusted server source.
/** Launchers the sheet presents without an extra note; anything else is flagged, not refused. */
export const ORVLET_LINK_COMMON_LAUNCHERS: ReadonlySet<string> = new Set([
  "npx",
  "uvx",
  "uv",
  "node",
  "python3",
  "python",
  "docker",
  "bunx",
  "deno",
  "pnpm",
]);

export interface OrvletRecipeLink {
  kind: "recipe";
  /** Suggested file name (validated recipe name). */
  name: string;
  recipe: RecipeDefinition;
}

export interface OrvletExtensionEnvKey {
  name: string;
  description?: string;
}

export type OrvletExtensionLinkServer =
  | { transport: "stdio"; command: string; args: string[]; envKeys: OrvletExtensionEnvKey[] }
  | { transport: "http" | "sse"; url: string };

export interface OrvletExtensionLink {
  kind: "extension";
  /** MCP server name the entry is saved under. */
  serverName: string;
  displayName: string;
  description?: string;
  server: OrvletExtensionLinkServer;
  /** Plain-English notes the sheet shows (unusual launcher, plain HTTP on this Mac). */
  notices: string[];
}

export type OrvletShareLink = OrvletRecipeLink | OrvletExtensionLink | OrvletSshLink | OrvletNewLink;

export type OrvletLinkParseResult =
  | { ok: true; link: OrvletShareLink }
  | { ok: false; error: string }
  /** A link this module does not handle (for example `orvlet://workspace/open`). */
  | { ok: false; unsupported: true; error: string };

/** A link Main received and validated, waiting for a window's confirmation sheet. */
export interface PendingOrvletShareLink {
  /** Unique per Main process, so a renderer can drop duplicates. */
  id: string;
  receivedAt: number;
  /** The link as received (cut to 4 KiB), shown as the sheet's source. */
  url: string;
  result: OrvletLinkParseResult;
}

class LinkError extends Error {}

function fail(message: string): never {
  throw new LinkError(message);
}

function routeOf(url: URL): string {
  // `orvlet://recipe?…` has host "recipe"; `orvlet:recipe?…` and `orvlet:///recipe` have none.
  const parts = [url.hostname, ...url.pathname.split("/")].filter((part) => part.length > 0);
  return parts.join("/").toLowerCase();
}

function singleParams(url: URL, allowed: readonly string[], repeated: readonly string[]): Map<string, string[]> {
  const values = new Map<string, string[]>();
  for (const [key, value] of url.searchParams) {
    if (!allowed.includes(key) && !repeated.includes(key)) fail(`The link has an unknown field "${truncate(key, 40)}".`);
    const list = values.get(key) ?? [];
    list.push(value);
    values.set(key, list);
  }
  for (const key of allowed) {
    if ((values.get(key)?.length ?? 0) > 1) fail(`The link repeats the field "${key}".`);
  }
  return values;
}

function text(
  values: Map<string, string[]>,
  key: string,
  label: string,
  max: number,
  options: { required?: boolean } = {},
): string | undefined {
  const value = values.get(key)?.[0];
  if (value === undefined || value.trim().length === 0) {
    if (options.required) fail(`The link has no ${label}.`);
    return undefined;
  }
  if (CONTROL_CHARACTERS.test(value) || hasUnsafeDisplayCharacters(value)) fail(`The ${label} contains control characters or text-direction marks.`);
  if (value.length > max) fail(`The ${label} is longer than ${max} characters.`);
  return value;
}

function truncate(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function decodeBase64Url(value: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*={0,2}$/u.test(value)) fail("The recipe data is not valid base64url.");
  const normalized = value.replace(/-/gu, "+").replace(/_/gu, "/").replace(/=+$/u, "");
  const padded = normalized + "=".repeat((4 - (normalized.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    fail("The recipe data is not valid base64url.");
  }
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}

function parseRecipeLink(url: URL): OrvletRecipeLink {
  const values = singleParams(url, ["config", "name"], []);
  const config = values.get("config")?.[0];
  if (!config) fail("The link has no recipe data.");
  // base64 grows data by a third; refuse before decoding anything larger than a recipe file.
  if (config.length > Math.ceil((RECIPE_MAX_FILE_BYTES * 4) / 3) + 4) {
    fail(`The recipe is larger than ${RECIPE_MAX_FILE_BYTES / 1024} KiB.`);
  }
  const bytes = decodeBase64Url(config);
  if (bytes.length > RECIPE_MAX_FILE_BYTES) fail(`The recipe is larger than ${RECIPE_MAX_FILE_BYTES / 1024} KiB.`);
  let json: unknown;
  try {
    json = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    fail("The recipe data is not valid JSON text.");
  }
  const validation = validateRecipeDefinition(json);
  if (!validation.ok) {
    fail(`The recipe is not valid: ${validation.issues.slice(0, 5).join("; ")}${validation.issues.length > 5 ? "; …" : ""}`);
  }
  const requestedName = text(values, "name", "recipe name", 64);
  if (requestedName !== undefined && !RECIPE_NAME_PATTERN.test(requestedName)) {
    fail("The recipe name must be lowercase letters, digits, - or _ (at most 64 characters).");
  }
  return { kind: "recipe", name: requestedName ?? slugifyRecipeName(validation.recipe.title), recipe: validation.recipe };
}

function isLoopbackHost(hostname: string): boolean {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return host === "localhost" || host === "::1" || /^127(?:\.\d{1,3}){3}$/u.test(host);
}

function validateCommand(command: string, notices: string[]): void {
  if (/\s/u.test(command)) fail("The command must be one program; put its arguments in separate arg fields.");
  if (command.startsWith("/")) {
    const segments = command.split("/").slice(1);
    if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
      fail("The command path must be a plain absolute path without . or .. parts.");
    }
    notices.push("The command is a program at a fixed path on this Mac.");
    return;
  }
  if (!BARE_COMMAND_PATTERN.test(command)) {
    fail("The command must be a program name (such as npx) or an absolute path.");
  }
  if (!ORVLET_LINK_COMMON_LAUNCHERS.has(command)) {
    notices.push(`"${command}" is not one of the usual MCP launchers (npx, uvx, docker, …). Check that you expect it.`);
  }
}

function parseEnvKey(raw: string): OrvletExtensionEnvKey {
  if (CONTROL_CHARACTERS.test(raw)) fail("An environment variable in the link contains control characters.");
  const equals = raw.indexOf("=");
  const name = (equals >= 0 ? raw.slice(0, equals) : raw).trim();
  const description = equals >= 0 ? raw.slice(equals + 1).trim() : "";
  if (!ENV_NAME_PATTERN.test(name)) fail(`"${truncate(name, 40)}" is not a valid environment variable name.`);
  if (isForbiddenServerEnvName(name)) {
    fail(`A link may not set the environment variable ${name}.`);
  }
  if (description.length > ORVLET_LINK_LIMITS.envDescription) {
    fail(`The description of ${name} is longer than ${ORVLET_LINK_LIMITS.envDescription} characters.`);
  }
  return { name, ...(description ? { description } : {}) };
}

function parseExtensionLink(url: URL): OrvletExtensionLink {
  const values = singleParams(url, ["id", "name", "description", "cmd", "url", "transport"], ["arg", "env"]);
  const notices: string[] = [];
  const displayName = text(values, "name", "name", ORVLET_LINK_LIMITS.displayName, { required: true })!;
  const description = text(values, "description", "description", ORVLET_LINK_LIMITS.description);
  const requestedId = text(values, "id", "server name", ORVLET_LINK_LIMITS.serverName);
  const serverName = requestedId ?? slugifyServerName(displayName);
  if (!SERVER_NAME_PATTERN.test(serverName)) {
    fail("The server name must be lowercase letters, digits, - or _ (at most 64 characters).");
  }
  if (MCP_BUNDLE_RESERVED_SERVER_NAMES.has(serverName)) fail(`"${serverName}" is reserved for a built-in server.`);
  const command = text(values, "cmd", "command", ORVLET_LINK_LIMITS.command);
  const remoteUrl = text(values, "url", "server URL", ORVLET_LINK_LIMITS.url);
  if (command && remoteUrl) fail("The link names both a command and a server URL; it must name one.");
  if (!command && !remoteUrl) fail("The link names neither a command nor a server URL.");
  const transport = text(values, "transport", "transport", 10);
  if (command) {
    if (transport !== undefined && transport !== "stdio") fail('A command link can only use transport "stdio".');
    validateCommand(command, notices);
    const args = values.get("arg") ?? [];
    if (args.length > ORVLET_LINK_LIMITS.args) fail(`The link has more than ${ORVLET_LINK_LIMITS.args} arguments.`);
    for (const arg of args) {
      if (CONTROL_CHARACTERS.test(arg) || hasUnsafeDisplayCharacters(arg)) fail("An argument contains control characters or text-direction marks.");
      if (arg.length > ORVLET_LINK_LIMITS.arg) fail(`An argument is longer than ${ORVLET_LINK_LIMITS.arg} characters.`);
    }
    const rawEnv = values.get("env") ?? [];
    if (rawEnv.length > ORVLET_LINK_LIMITS.envKeys) {
      fail(`The link names more than ${ORVLET_LINK_LIMITS.envKeys} environment variables.`);
    }
    const envKeys = rawEnv.map(parseEnvKey);
    const seen = new Set<string>();
    for (const key of envKeys) {
      if (seen.has(key.name)) fail(`The link names the environment variable ${key.name} twice.`);
      seen.add(key.name);
    }
    return {
      kind: "extension",
      serverName,
      displayName,
      ...(description ? { description } : {}),
      server: { transport: "stdio", command, args, envKeys },
      notices,
    };
  }
  if ((values.get("arg")?.length ?? 0) > 0 || (values.get("env")?.length ?? 0) > 0) {
    fail("Arguments and environment variables are only allowed with a command.");
  }
  let parsed: URL;
  try {
    parsed = new URL(remoteUrl!);
  } catch {
    fail("The server URL is not a valid URL.");
  }
  if (parsed.username || parsed.password) fail("The server URL may not contain a user name or password.");
  if (parsed.protocol === "http:") {
    if (!isLoopbackHost(parsed.hostname)) fail("A server URL must use https (plain http only for this Mac).");
    notices.push("The server runs on this Mac over plain http.");
  } else if (parsed.protocol !== "https:") {
    fail("A server URL must use https.");
  }
  const kind = transport ?? "http";
  if (kind !== "http" && kind !== "sse") fail('A server URL link can only use transport "http" or "sse".');
  return {
    kind: "extension",
    serverName,
    displayName,
    ...(description ? { description } : {}),
    server: { transport: kind, url: parsed.toString() },
    notices,
  };
}

function slugifyServerName(displayName: string): string {
  const slug = displayName
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^[-_]+|[-_]+$/gu, "")
    .slice(0, 64)
    .replace(/[-_]+$/gu, "");
  return slug || "mcp-server";
}

/** Whether a URL is an `orvlet://` link this module parses (recipe or extension install). */
export function isOrvletShareLinkUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.protocol !== ORVLET_LINK_SCHEME) return false;
    const route = routeOf(url);
    return route === "recipe" || route === "extension" || route === "extension/install" || isOrvletSshLinkRoute(route) || isOrvletNewLinkRoute(route);
  } catch {
    return false;
  }
}

export function parseOrvletShareLink(raw: string): OrvletLinkParseResult {
  if (typeof raw !== "string") return { ok: false, error: "The link is not text." };
  if (raw.length > ORVLET_LINK_MAX_LENGTH) {
    return { ok: false, error: `The link is longer than ${ORVLET_LINK_MAX_LENGTH / 1024} KiB.` };
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: "The link is not a valid URL." };
  }
  if (url.protocol !== ORVLET_LINK_SCHEME) return { ok: false, error: "The link is not an orvlet:// link." };
  if (url.username || url.password || url.port) return { ok: false, error: "The link has an unexpected form." };
  const route = routeOf(url);
  try {
    if (route === "recipe") return { ok: true, link: parseRecipeLink(url) };
    if (route === "extension" || route === "extension/install") return { ok: true, link: parseExtensionLink(url) };
    if (isOrvletSshLinkRoute(route)) return parseOrvletSshLink(url);
    if (isOrvletNewLinkRoute(route)) return parseOrvletNewLink(url);
  } catch (error) {
    if (error instanceof LinkError) return { ok: false, error: error.message };
    return { ok: false, error: "The link could not be read." };
  }
  return { ok: false, unsupported: true, error: `Orvlet does not know the link "orvlet://${truncate(route, 60)}".` };
}

/** `orvlet://recipe?config=…&name=…` for sharing a valid recipe; fails when it would be too long. */
export function buildRecipeShareLink(
  recipe: RecipeDefinition,
  name?: string,
): { ok: true; url: string } | { ok: false; error: string } {
  const validation = validateRecipeDefinition(recipe);
  if (!validation.ok) return { ok: false, error: `The recipe is not valid: ${validation.issues[0] ?? ""}` };
  const bytes = new TextEncoder().encode(JSON.stringify(validation.recipe));
  if (bytes.length > RECIPE_MAX_FILE_BYTES) {
    return { ok: false, error: `The recipe is larger than ${RECIPE_MAX_FILE_BYTES / 1024} KiB and cannot be shared as a link.` };
  }
  const params = new URLSearchParams();
  params.set("config", encodeBase64Url(bytes));
  if (name && RECIPE_NAME_PATTERN.test(name)) params.set("name", name);
  const url = `orvlet://recipe?${params.toString()}`;
  if (url.length > ORVLET_LINK_MAX_LENGTH) return { ok: false, error: "The recipe is too large to share as a link." };
  return { ok: true, url };
}

/** The MCP server entry a confirmed extension link saves (env values typed by the user, never from the link). */
export function buildMcpServerConfigFromLink(
  link: OrvletExtensionLink,
  envValues: Readonly<Record<string, string>>,
  enabled: boolean,
): Record<string, unknown> {
  if (link.server.transport === "stdio") {
    const env: Record<string, string> = {};
    for (const key of link.server.envKeys) {
      const value = envValues[key.name];
      if (typeof value === "string" && value.length > 0) env[key.name] = value;
    }
    return {
      type: "stdio",
      command: link.server.command,
      args: [...link.server.args],
      ...(Object.keys(env).length > 0 ? { env } : {}),
      enabled,
    };
  }
  return { type: link.server.transport, url: link.server.url, enabled };
}
