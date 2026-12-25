/**
 * Official MCP Registry (https://registry.modelcontextprotocol.io) search results and the read-only
 * mapping from a registry `server.json` to a user-configured MCP server draft
 * (specs/plugin-sources.md). The mapping uses only what the server declares; it never invents
 * secrets or commands. Nothing here performs network access.
 */
import { z } from "zod";

export const MCP_REGISTRY_BASE_URL = "https://registry.modelcontextprotocol.io";
export const MCP_REGISTRY_SERVERS_PATH = "/v0.1/servers";
export const MCP_REGISTRY_PAGE_SIZE = 20;
export const MCP_REGISTRY_MAX_QUERY_LENGTH = 200;

const inputSchema = z.object({
  description: z.string().optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  format: z.string().optional(),
  value: z.string().optional(),
  default: z.string().optional(),
  choices: z.array(z.string()).optional(),
});

const inputWithVariablesSchema = inputSchema.extend({
  variables: z.record(z.string(), inputSchema).optional(),
});

const argumentSchema = inputWithVariablesSchema.extend({
  type: z.enum(["positional", "named"]),
  name: z.string().optional(),
  valueHint: z.string().optional(),
  isRepeated: z.boolean().optional(),
});

const keyValueInputSchema = inputWithVariablesSchema.extend({ name: z.string().min(1) });

const transportSchema = z.object({
  type: z.string(),
  url: z.string().optional(),
  headers: z.array(keyValueInputSchema).optional(),
});

const packageSchema = z.object({
  registryType: z.string(),
  registryBaseUrl: z.string().optional(),
  identifier: z.string().min(1),
  version: z.string().optional(),
  runtimeHint: z.string().optional(),
  transport: transportSchema,
  runtimeArguments: z.array(argumentSchema).optional(),
  packageArguments: z.array(argumentSchema).optional(),
  environmentVariables: z.array(keyValueInputSchema).optional(),
});

export const mcpRegistryServerSchema = z.object({
  name: z.string().min(1),
  title: z.string().optional(),
  description: z.string().optional(),
  version: z.string().optional(),
  websiteUrl: z.string().optional(),
  repository: z.object({ url: z.string().optional(), source: z.string().optional() }).optional(),
  packages: z.array(packageSchema).optional(),
  remotes: z.array(transportSchema).optional(),
});

export type McpRegistryServer = z.infer<typeof mcpRegistryServerSchema>;

const searchResponseSchema = z.object({
  servers: z.array(
    z.object({
      server: z.unknown(),
      _meta: z.record(z.string(), z.unknown()).optional(),
    }),
  ),
  metadata: z.object({ nextCursor: z.string().optional() }).optional(),
});

export interface McpRegistrySearchRequest {
  query: string;
  cursor?: string;
}

export interface McpRegistrySearchResult {
  servers: McpRegistryServer[];
  /** Entries that did not match the published server.json shape; they are skipped, not repaired. */
  skipped: number;
  nextCursor?: string;
}

/** Builds the search URL; the host is fixed so a query cannot redirect the request elsewhere. */
export function buildMcpRegistrySearchUrl(request: McpRegistrySearchRequest): string {
  const url = new URL(MCP_REGISTRY_SERVERS_PATH, MCP_REGISTRY_BASE_URL);
  const query = request.query.trim().slice(0, MCP_REGISTRY_MAX_QUERY_LENGTH);
  if (query) url.searchParams.set("search", query);
  url.searchParams.set("version", "latest");
  url.searchParams.set("limit", String(MCP_REGISTRY_PAGE_SIZE));
  if (request.cursor) url.searchParams.set("cursor", request.cursor);
  return url.toString();
}

/** Runtime-validates a registry search response. Throws when the envelope is not the registry's. */
export function parseMcpRegistrySearchResponse(value: unknown): McpRegistrySearchResult {
  const envelope = searchResponseSchema.parse(value);
  const servers: McpRegistryServer[] = [];
  let skipped = 0;
  for (const item of envelope.servers) {
    const parsed = mcpRegistryServerSchema.safeParse(item.server);
    if (parsed.success) servers.push(parsed.data);
    else skipped += 1;
  }
  const nextCursor = envelope.metadata?.nextCursor;
  return { servers, skipped, ...(nextCursor ? { nextCursor } : {}) };
}

/** Fields of the MCP settings form a registry draft fills. */
export interface McpRegistryServerDraft {
  /** Stable key within one server, e.g. `remote:0` or `package:npm:0`. */
  key: string;
  label: string;
  name: string;
  type: "stdio" | "http" | "sse";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  /** Inputs the user must still provide (empty values or `<placeholder>` arguments). */
  requiredInputs: string[];
  /** Declared secret inputs; left empty for the user. */
  secretInputs: string[];
}

export interface McpRegistryUnsupportedOption {
  key: string;
  label: string;
  reason: string;
}

export interface McpRegistryServerOptions {
  drafts: McpRegistryServerDraft[];
  unsupported: McpRegistryUnsupportedOption[];
}

type RegistryArgument = z.infer<typeof argumentSchema>;
type RegistryKeyValue = z.infer<typeof keyValueInputSchema>;

interface InputCollector {
  required: Set<string>;
  secrets: Set<string>;
}

const PACKAGE_RUNTIMES: Record<string, { hint: string; command: string; defaultArgs: string[] }> = {
  npm: { hint: "npx", command: "npx", defaultArgs: ["-y"] },
  pypi: { hint: "uvx", command: "uvx", defaultArgs: [] },
  oci: { hint: "docker", command: "docker", defaultArgs: [] },
};

/** `io.github.owner/server-name` → `server-name`, restricted to a safe config key. */
export function toMcpRegistryDraftName(serverName: string): string {
  const last = serverName.split("/").filter(Boolean).at(-1) ?? serverName;
  const normalized = last
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  return normalized || "mcp-server";
}

function substituteVariables(
  value: string,
  variables: Record<string, z.infer<typeof inputSchema>> | undefined,
  collector: InputCollector,
): string {
  return value.replace(/\{([^{}]+)\}/gu, (match, key: string) => {
    const variable = variables?.[key];
    const resolved = variable?.value ?? variable?.default;
    if (resolved !== undefined && variable?.isSecret !== true) return resolved;
    collector.required.add(key);
    if (variable?.isSecret) collector.secrets.add(key);
    return match;
  });
}

function resolveInputValue(
  input: z.infer<typeof inputWithVariablesSchema>,
  label: string,
  collector: InputCollector,
): string | undefined {
  if (input.isSecret) {
    collector.secrets.add(label);
    // A fixed value is part of the declared configuration; a secret default is never filled in.
    if (input.value !== undefined)
      return substituteVariables(input.value, input.variables, collector);
    if (input.isRequired) collector.required.add(label);
    return undefined;
  }
  const raw = input.value ?? input.default;
  if (raw === undefined) {
    if (input.isRequired) collector.required.add(label);
    return undefined;
  }
  return substituteVariables(raw, input.variables, collector);
}

function mapArguments(
  args: readonly RegistryArgument[] | undefined,
  collector: InputCollector,
): string[] {
  const result: string[] = [];
  for (const argument of args ?? []) {
    if (argument.type === "positional") {
      const label = argument.valueHint ?? "value";
      const value = resolveInputValue(argument, label, collector);
      if (value !== undefined) result.push(value);
      else if (argument.isRequired) result.push(`<${label}>`);
      continue;
    }
    const flag = argument.name?.trim();
    if (!flag) continue;
    const hasValueSpec =
      argument.value !== undefined ||
      argument.default !== undefined ||
      argument.valueHint !== undefined ||
      argument.format !== undefined;
    if (!hasValueSpec) {
      // A bare flag such as `--stdio`: include it only when the server requires it.
      if (argument.isRequired) result.push(flag);
      continue;
    }
    const label = argument.valueHint ?? flag.replace(/^-+/u, "");
    const value = resolveInputValue(argument, label, collector);
    if (value !== undefined) result.push(`${flag}=${value}`);
    else if (argument.isRequired) result.push(`${flag}=<${label}>`);
  }
  return result;
}

function mapKeyValues(
  inputs: readonly RegistryKeyValue[] | undefined,
  collector: InputCollector,
): Record<string, string> | undefined {
  if (!inputs?.length) return undefined;
  const result: Record<string, string> = {};
  for (const input of inputs) {
    const value = resolveInputValue(input, input.name, collector);
    if (value !== undefined) result[input.name] = value;
    else if (input.isRequired) result[input.name] = "";
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function containsWhitespace(values: readonly string[]): boolean {
  return values.some((value) => /\s/u.test(value));
}

function newCollector(): InputCollector {
  return { required: new Set(), secrets: new Set() };
}

function finishDraft(
  draft: Omit<McpRegistryServerDraft, "requiredInputs" | "secretInputs">,
  collector: InputCollector,
): McpRegistryServerDraft {
  return {
    ...draft,
    requiredInputs: [...collector.required],
    secretInputs: [...collector.secrets],
  };
}

function ociImageReference(identifier: string, version: string | undefined): string {
  const lastSegment = identifier.split("/").at(-1) ?? identifier;
  if (identifier.includes("@sha256:") || lastSegment.includes(":") || !version) return identifier;
  return `${identifier}:${version}`;
}

function mapPackage(
  pkg: z.infer<typeof packageSchema>,
  index: number,
  name: string,
): McpRegistryServerDraft | McpRegistryUnsupportedOption {
  const key = `package:${pkg.registryType}:${index}`;
  const label = `${pkg.registryType} package ${pkg.identifier}`;
  const runtime = PACKAGE_RUNTIMES[pkg.registryType];
  if (!runtime) {
    return { key, label, reason: `Registry type "${pkg.registryType}" is not supported.` };
  }
  if (pkg.runtimeHint && pkg.runtimeHint !== runtime.hint) {
    return { key, label, reason: `Runtime "${pkg.runtimeHint}" is not supported.` };
  }
  if (pkg.transport.type !== "stdio") {
    return { key, label, reason: `A local ${pkg.transport.type} package cannot be started here.` };
  }
  if (pkg.registryType !== "oci" && !pkg.version) {
    return { key, label, reason: "The package does not declare a version." };
  }
  const collector = newCollector();
  const runtimeArgs = pkg.runtimeArguments
    ? mapArguments(pkg.runtimeArguments, collector)
    : runtime.defaultArgs;
  const packageArgs = mapArguments(pkg.packageArguments, collector);
  const env = mapKeyValues(pkg.environmentVariables, collector);
  let args: string[];
  if (pkg.registryType === "npm") {
    args = [...runtimeArgs, `${pkg.identifier}@${pkg.version}`, ...packageArgs];
  } else if (pkg.registryType === "pypi") {
    args = [...runtimeArgs, `${pkg.identifier}==${pkg.version}`, ...packageArgs];
  } else {
    // Environment variables reach a container only through `-e NAME`; values stay in the docker env.
    const envFlags = Object.keys(env ?? {}).flatMap((envName) => ["-e", envName]);
    args = [
      "run",
      "-i",
      "--rm",
      ...envFlags,
      ...runtimeArgs,
      ociImageReference(pkg.identifier, pkg.version),
      ...packageArgs,
    ];
  }
  if (containsWhitespace(args)) {
    return { key, label, reason: "An argument contains spaces, which the MCP form cannot keep." };
  }
  return finishDraft(
    {
      key,
      label,
      name,
      type: "stdio",
      command: runtime.command,
      args,
      ...(env ? { env } : {}),
    },
    collector,
  );
}

function mapRemote(
  remote: z.infer<typeof transportSchema>,
  index: number,
  name: string,
): McpRegistryServerDraft | McpRegistryUnsupportedOption {
  const key = `remote:${index}`;
  const type = remote.type === "streamable-http" ? "http" : remote.type === "sse" ? "sse" : null;
  const label = `Remote ${remote.type}`;
  if (!type) return { key, label, reason: `Transport "${remote.type}" is not supported.` };
  const collector = newCollector();
  const url = remote.url ? substituteVariables(remote.url, undefined, collector) : "";
  let parsed: URL | null = null;
  try {
    parsed = url ? new URL(url.replace(/\{[^{}]+\}/gu, "placeholder")) : null;
  } catch {
    parsed = null;
  }
  if (!parsed || parsed.protocol !== "https:") {
    return { key, label, reason: "The remote does not declare an https URL." };
  }
  const headers = mapKeyValues(remote.headers, collector);
  return finishDraft(
    { key, label: `${label} ${parsed.host}`, name, type, url, ...(headers ? { headers } : {}) },
    collector,
  );
}

/** Maps a registry server to MCP server drafts (remotes first), plus options that cannot be mapped. */
export function mapMcpRegistryServer(server: McpRegistryServer): McpRegistryServerOptions {
  const name = toMcpRegistryDraftName(server.name);
  const drafts: McpRegistryServerDraft[] = [];
  const unsupported: McpRegistryUnsupportedOption[] = [];
  const results = [
    ...(server.remotes ?? []).map((remote, index) => mapRemote(remote, index, name)),
    ...(server.packages ?? []).map((pkg, index) => mapPackage(pkg, index, name)),
  ];
  for (const result of results) {
    if ("reason" in result) unsupported.push(result);
    else drafts.push(result);
  }
  return { drafts, unsupported };
}
