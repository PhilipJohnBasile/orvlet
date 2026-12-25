// Replaces `${orvlet_credential:mcp-bundle:<id>:<key>}` references in MCP servers before the Host
// hands them to the agent (specs/mcp-bundles.md). A reference resolves only for the server Orvlet
// installed for that bundle, with exactly the launch Orvlet wrote (command, arguments and
// environment), so an edited or project-scoped entry cannot pull a bundle's secret (or any other
// credential) into another process, for example by adding NODE_OPTIONS or another variable.
import {
  MCP_BUNDLE_CREDENTIAL_PREFIX,
  MCP_CREDENTIAL_REFERENCE_PATTERN,
  type OrvletAgentMcpServer,
} from "@orvlet/shared";

export interface McpBundleLaunchRecord {
  bundleId: string;
  serverName: string;
  /** `env` as written at install (secrets as references); a record without it matches no env. */
  launch: { command: string; args: string[]; env?: Record<string, string> };
}

export interface McpCredentialReferenceDeps {
  load(key: string): Promise<string | null>;
  readRecords(): Promise<McpBundleLaunchRecord[]>;
  warn?(message: string, details: Record<string, unknown>): void;
}

function references(value: string): string[] {
  return [...value.matchAll(MCP_CREDENTIAL_REFERENCE_PATTERN)].map((match) => match[1] ?? "");
}

function sameLaunch(
  server: { command: string; args: string[]; env: Array<{ name: string; value: string }> },
  record: McpBundleLaunchRecord,
): boolean {
  const recordEnv = Object.entries(record.launch.env ?? {});
  const serverNames = new Set(server.env.map((entry) => entry.name));
  return (
    server.command === record.launch.command &&
    server.args.length === record.launch.args.length &&
    server.args.every((arg, index) => arg === record.launch.args[index]) &&
    serverNames.size === server.env.length &&
    server.env.length === recordEnv.length &&
    recordEnv.every(([name, value]) => server.env.some((entry) => entry.name === name && entry.value === value))
  );
}

export async function resolveMcpServerCredentialReferences(
  servers: OrvletAgentMcpServer[],
  deps: McpCredentialReferenceDeps,
): Promise<OrvletAgentMcpServer[]> {
  const needsResolution = servers.some(
    (server) =>
      "command" in server &&
      [...server.args, ...server.env.map((entry) => entry.value)].some((value) => references(value).length > 0),
  );
  if (!needsResolution) return servers;
  const records = await deps.readRecords();
  const resolved: OrvletAgentMcpServer[] = [];
  for (const server of servers) {
    if (!("command" in server)) {
      resolved.push(server);
      continue;
    }
    const keys = [...new Set([...server.args, ...server.env.map((entry) => entry.value)].flatMap(references))];
    if (keys.length === 0) {
      resolved.push(server);
      continue;
    }
    const record = records.find((candidate) => candidate.serverName === server.name && sameLaunch(server, candidate));
    const allowedPrefix = record ? `${MCP_BUNDLE_CREDENTIAL_PREFIX}${record.bundleId}:` : null;
    if (!record || !allowedPrefix || keys.some((key) => !key.startsWith(allowedPrefix))) {
      deps.warn?.("MCP server not started: it references credentials it does not own", { server: server.name });
      continue;
    }
    const values = new Map<string, string>();
    let missing = false;
    for (const key of keys) {
      const value = await deps.load(key).catch(() => null);
      if (value === null || value === "") {
        missing = true;
        break;
      }
      values.set(key, value);
    }
    if (missing) {
      deps.warn?.("MCP server not started: a secret setting is missing from the credential store", {
        server: server.name,
      });
      continue;
    }
    const substitute = (value: string) =>
      value.replace(MCP_CREDENTIAL_REFERENCE_PATTERN, (_match, key: string) => values.get(key) ?? "");
    resolved.push({
      ...server,
      args: server.args.map(substitute),
      env: server.env.map((entry) => ({ name: entry.name, value: substitute(entry.value) })),
    });
  }
  return resolved;
}
