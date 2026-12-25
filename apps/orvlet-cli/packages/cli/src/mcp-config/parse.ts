// Argument parsing and entry building for `orvlet mcp add|remove|list|get|login`
// (specs/headless-cli.md). The new entry is validated with the agent's own configuration schema
// before anything is written.
import { OrvletConfigFileSchema } from "@orvlet/adapters/config";
import type { McpConfigScope, McpServerEntry } from "./config-files.js";

export const MCP_SERVER_NAME_PATTERN = /^[A-Za-z0-9_-]{1,64}$/u;
const ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const HEADER_NAME_PATTERN = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/u;

export class McpUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpUsageError";
  }
}

export type McpConfigCommand =
  | { action: "add"; name: string; scope: McpConfigScope; entry: McpServerEntry }
  | { action: "remove"; name: string; scope: McpConfigScope }
  | { action: "list"; scope?: McpConfigScope; json: boolean }
  | { action: "get"; name: string; scope?: McpConfigScope; json: boolean }
  | {
      action: "login";
      name: string;
      scope?: McpConfigScope;
      openBrowser: boolean;
      /** Pre-registered OAuth client id (specs/mcp-oauth-storage.md, "Pre-registered client"). */
      clientId?: string;
      /** Read the client secret from standard input (or ORVLET_MCP_CLIENT_SECRET) and keep it in the credential store. */
      clientSecretStdin: boolean;
    }
  | { action: "logout"; name: string; scope?: McpConfigScope }
  | { action: "cost"; name: string; scope?: McpConfigScope; cli?: string; json: boolean };

export const MCP_CONFIG_USAGE = [
  "Usage:",
  "  orvlet mcp add <name> [--scope user|project] [--env KEY=VALUE]... [--header \"Name: value\"]...",
  "                        (--url <url> [--transport http|sse] | -- <command> [args...])",
  "  orvlet mcp remove <name> [--scope user|project]",
  "  orvlet mcp list [--scope user|project] [--json]",
  "  orvlet mcp get <name> [--scope user|project] [--json]",
  "  orvlet mcp login <name> [--scope user|project] [--no-browser] [--client-id <id> [--client-secret-stdin]]",
  "  orvlet mcp logout <name> [--scope user|project]",
  "  orvlet mcp cost <name> [--scope user|project] [--cli <command>] [--json]",
  "  orvlet mcp serve [--bridge-file <path>]",
  "",
  "User scope writes ~/.orvlet/cli/config.json; project scope writes .orvlet/config.json in the",
  "current folder and needs the folder to be trusted in Orvlet.",
  "",
].join("\n");

function parseScope(value: string | undefined): McpConfigScope {
  if (value === "user" || value === "project") return value;
  throw new McpUsageError(`--scope must be user or project (received: ${value ?? "nothing"}).`);
}

function checkName(name: string | undefined): string {
  if (!name) throw new McpUsageError("Missing server name.");
  if (!MCP_SERVER_NAME_PATTERN.test(name)) {
    throw new McpUsageError(`Server names use letters, digits, - and _ (at most 64): ${JSON.stringify(name)}.`);
  }
  return name;
}

interface RawOptions {
  positionals: string[];
  command: string[];
  values: Map<string, string[]>;
  flags: Set<string>;
}

const VALUE_OPTIONS = new Set(["--scope", "--env", "--header", "--url", "--transport", "--client-id", "--cli"]);
const FLAG_OPTIONS = new Set(["--json", "--no-browser", "--client-secret-stdin"]);

function splitArgs(argv: readonly string[]): RawOptions {
  const raw: RawOptions = { positionals: [], command: [], values: new Map(), flags: new Set() };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;
    if (arg === "--") {
      raw.command = argv.slice(index + 1);
      break;
    }
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (VALUE_OPTIONS.has(flag)) {
      const value = inline ?? argv[index + 1];
      if (value === undefined) throw new McpUsageError(`${flag} needs a value.`);
      if (inline === undefined) index += 1;
      raw.values.set(flag, [...(raw.values.get(flag) ?? []), value]);
    } else if (FLAG_OPTIONS.has(arg)) {
      raw.flags.add(arg);
    } else if (arg.startsWith("-")) {
      throw new McpUsageError(`Unknown option: ${arg}`);
    } else {
      raw.positionals.push(arg);
    }
  }
  return raw;
}

function single(raw: RawOptions, flag: string): string | undefined {
  const values = raw.values.get(flag);
  if (values && values.length > 1) throw new McpUsageError(`${flag} can be given once.`);
  return values?.[0];
}

function allow(raw: RawOptions, action: string, allowed: readonly string[]): void {
  for (const flag of [...raw.values.keys(), ...raw.flags]) {
    if (!allowed.includes(flag)) throw new McpUsageError(`${flag} cannot be used with mcp ${action}.`);
  }
  if (raw.command.length > 0 && action !== "add") throw new McpUsageError(`mcp ${action} takes no command.`);
}

function parseEnv(values: readonly string[]): Record<string, string> | undefined {
  if (values.length === 0) return undefined;
  const env: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf("=");
    const key = separator > 0 ? value.slice(0, separator) : "";
    if (!ENV_KEY_PATTERN.test(key)) throw new McpUsageError(`--env needs KEY=VALUE (received a value without a valid key).`);
    env[key] = value.slice(separator + 1);
  }
  return env;
}

function parseHeaders(values: readonly string[]): Record<string, string> | undefined {
  if (values.length === 0) return undefined;
  const headers: Record<string, string> = {};
  for (const value of values) {
    const separator = value.indexOf(":");
    const name = separator > 0 ? value.slice(0, separator).trim() : "";
    if (!HEADER_NAME_PATTERN.test(name)) throw new McpUsageError(`--header needs "Name: value".`);
    headers[name] = value.slice(separator + 1).trim();
  }
  return headers;
}

function buildEntry(raw: RawOptions): McpServerEntry {
  const url = single(raw, "--url");
  const transport = single(raw, "--transport");
  const env = parseEnv(raw.values.get("--env") ?? []);
  const headers = parseHeaders(raw.values.get("--header") ?? []);
  if (url !== undefined && raw.command.length > 0) throw new McpUsageError("Give either --url or -- <command>, not both.");
  let entry: McpServerEntry;
  if (url !== undefined) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new McpUsageError(`Not a URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new McpUsageError("--url must be http or https.");
    if (env) throw new McpUsageError("--env is only for command servers; use --header for URL servers.");
    if (transport !== undefined && transport !== "http" && transport !== "sse") {
      throw new McpUsageError("--transport must be http or sse.");
    }
    entry = { type: transport ?? "http", url, ...(headers ? { headers } : {}) };
  } else {
    const [command, ...args] = raw.command;
    if (!command) throw new McpUsageError("Give --url <url> or -- <command> [args...].");
    if (headers) throw new McpUsageError("--header is only for URL servers.");
    if (transport !== undefined) throw new McpUsageError("--transport is only for URL servers.");
    entry = { type: "stdio", command, ...(args.length > 0 ? { args } : {}), ...(env ? { env } : {}) };
  }
  return entry;
}

/** Checks one entry with the agent's configuration schema. */
export function validateMcpEntry(name: string, entry: McpServerEntry): void {
  const result = OrvletConfigFileSchema.safeParse({ mcp: { servers: { [name]: entry } } });
  if (!result.success) {
    const issue = result.error.issues[0];
    throw new McpUsageError(`The server configuration is not valid: ${issue?.message ?? "unknown problem"}.`);
  }
}

export function parseMcpConfigCommand(argv: readonly string[]): McpConfigCommand {
  const [action, ...rest] = argv;
  const raw = splitArgs(rest);
  const scopeValue = single(raw, "--scope");
  const scope = scopeValue === undefined ? undefined : parseScope(scopeValue);
  switch (action) {
    case "add": {
      allow(raw, action, ["--scope", "--env", "--header", "--url", "--transport"]);
      if (raw.positionals.length !== 1) throw new McpUsageError("mcp add takes one name; put the command after --.");
      const name = checkName(raw.positionals[0]);
      const entry = buildEntry(raw);
      validateMcpEntry(name, entry);
      return { action, name, scope: scope ?? "user", entry };
    }
    case "remove":
      allow(raw, action, ["--scope"]);
      if (raw.positionals.length !== 1) throw new McpUsageError("mcp remove takes one name.");
      return { action, name: checkName(raw.positionals[0]), scope: scope ?? "user" };
    case "list":
      allow(raw, action, ["--scope", "--json"]);
      if (raw.positionals.length > 0) throw new McpUsageError("mcp list takes no name.");
      return { action, ...(scope ? { scope } : {}), json: raw.flags.has("--json") };
    case "get":
      allow(raw, action, ["--scope", "--json"]);
      if (raw.positionals.length !== 1) throw new McpUsageError("mcp get takes one name.");
      return { action, name: checkName(raw.positionals[0]), ...(scope ? { scope } : {}), json: raw.flags.has("--json") };
    case "login":
      allow(raw, action, ["--scope", "--no-browser", "--client-id", "--client-secret-stdin"]);
      if (raw.positionals.length !== 1) throw new McpUsageError("mcp login takes one name.");
      {
        const clientId = single(raw, "--client-id")?.trim();
        if (single(raw, "--client-id") !== undefined && !clientId) throw new McpUsageError("--client-id needs a value.");
        if (raw.flags.has("--client-secret-stdin") && !clientId) {
          throw new McpUsageError("--client-secret-stdin needs --client-id.");
        }
        return {
          action,
          name: checkName(raw.positionals[0]),
          ...(scope ? { scope } : {}),
          openBrowser: !raw.flags.has("--no-browser"),
          ...(clientId ? { clientId } : {}),
          clientSecretStdin: raw.flags.has("--client-secret-stdin"),
        };
      }
    case "logout":
      allow(raw, action, ["--scope"]);
      if (raw.positionals.length !== 1) throw new McpUsageError("mcp logout takes one name.");
      return { action, name: checkName(raw.positionals[0]), ...(scope ? { scope } : {}) };
    case "cost": {
      allow(raw, action, ["--scope", "--cli", "--json"]);
      if (raw.positionals.length !== 1) throw new McpUsageError("mcp cost takes one name.");
      const cli = single(raw, "--cli");
      return {
        action,
        name: checkName(raw.positionals[0]),
        ...(scope ? { scope } : {}),
        ...(cli !== undefined ? { cli } : {}),
        json: raw.flags.has("--json"),
      };
    }
    default:
      throw new McpUsageError(action ? `Unknown mcp command: ${action}` : "Missing mcp command.");
  }
}
