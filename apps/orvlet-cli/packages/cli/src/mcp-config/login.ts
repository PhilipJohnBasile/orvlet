// `orvlet mcp login <name>` (specs/headless-cli.md): signs in to an HTTP/SSE MCP server with the
// agent's own MCP OAuth flow and credential store, by connecting that one server through the MCP
// adapter (which runs the interactive authorization when the server asks for it). The URL is
// printed, and opened in the default browser unless --no-browser. The connection is closed after.
import { execFile } from "node:child_process";
import type { McpServerConfig } from "@orvlet/contracts";
import { OrvletConfigFileSchema } from "@orvlet/adapters/config";
import {
  McpConfigError,
  mcpConfigLocation,
  writeScopeServer,
  type McpServerRecord,
} from "./config-files.js";

const LOGIN_TIMEOUT_MS = 5 * 60_000;

/** Why a server has nothing to sign in to, or undefined when login applies. */
export function loginRefusal(record: McpServerRecord): string | undefined {
  const entry = record.entry;
  const type = typeof entry.type === "string" ? entry.type : typeof entry.url === "string" ? "http" : "stdio";
  if (type === "stdio") return `“${record.name}” is a command server; only URL servers sign in.`;
  const oauth = entry.oauth as { type?: unknown } | undefined;
  if (oauth?.type === "client_credentials") {
    return `“${record.name}” uses client credentials; there is no browser sign-in.`;
  }
  const headers = (entry.headers ?? entry.http_headers) as Record<string, unknown> | undefined;
  if (!oauth && headers && Object.keys(headers).some((name) => name.toLowerCase() === "authorization")) {
    return `“${record.name}” sends its own Authorization header; there is nothing to sign in to.`;
  }
  return undefined;
}

/**
 * `orvlet mcp login` is an explicit sign-in request, so it counts as consent for this run only
 * (specs/mcp-oauth-storage.md, "Sign-in consent"). The configuration file is not changed, and the
 * sign-in record key does not include the consent, so the stored sign-in is reused later.
 */
export function withLoginSignInConsent(config: McpServerConfig): McpServerConfig {
  if (config.type === "stdio" || config.oauth?.type !== "authorization_code") return config;
  if (config.oauth.signInConsent !== "ask") return config;
  return { ...config, oauth: { ...config.oauth, signInConsent: "allowed" } };
}

function openInBrowser(url: string): void {
  const opener = process.platform === "darwin" ? "open" : "xdg-open";
  execFile(opener, [url], () => undefined);
}

/** `orvlet mcp logout <name>` (specs/mcp-oauth-storage.md): removes the server's sign-in records. */
export async function runMcpLogout(input: { record: McpServerRecord; env: NodeJS.ProcessEnv }): Promise<number> {
  const refusal = loginRefusal(input.record);
  if (refusal) throw new McpConfigError(`“${input.record.name}” has no Orvlet sign-in to remove.`);
  const parsed = OrvletConfigFileSchema.safeParse({ mcp: { servers: { [input.record.name]: input.record.entry } } });
  const config = parsed.success ? parsed.data.mcp?.servers?.[input.record.name] : undefined;
  if (!config) throw new McpConfigError(`The configuration of “${input.record.name}” is not valid.`);
  const { signOutMcpServer } = await import("@orvlet/adapters/mcp");
  return (await signOutMcpServer({ name: input.record.name, config: config as McpServerConfig, env: input.env })).removed;
}

export async function runMcpLogin(input: {
  record: McpServerRecord;
  openBrowser: boolean;
  env: NodeJS.ProcessEnv;
  cwd: string;
  stderr: NodeJS.WritableStream;
  version: string;
}): Promise<void> {
  const refusal = loginRefusal(input.record);
  if (refusal) throw new McpConfigError(refusal);
  const parsed = OrvletConfigFileSchema.safeParse({ mcp: { servers: { [input.record.name]: input.record.entry } } });
  const config = parsed.success ? parsed.data.mcp?.servers?.[input.record.name] : undefined;
  if (!config) throw new McpConfigError(`The configuration of “${input.record.name}” is not valid.`);
  const { createMcpAdapter } = await import("@orvlet/adapters/mcp");
  const adapter = createMcpAdapter({
    clientName: "orvlet",
    clientVersion: input.version,
    env: input.env,
    workingDirectory: input.cwd,
    mcpOAuth: {
      authorizationTimeoutMs: LOGIN_TIMEOUT_MS,
      openAuthorizationUrl: (context) => {
        input.stderr.write(`Sign in to “${context.serverName}” in your browser:\n${context.authorizationUrl}\n`);
        if (input.openBrowser) openInBrowser(context.authorizationUrl);
      },
    },
  });
  try {
    const status = await adapter.connectServer(
      input.record.name,
      withLoginSignInConsent(config as McpServerConfig),
    );
    if (status.status !== "connected") {
      const detail = status.failureKind ?? status.status;
      throw new McpConfigError(`Could not sign in to “${input.record.name}” (${detail}).`);
    }
  } finally {
    await adapter.close().catch(() => undefined);
  }
}

/**
 * `orvlet mcp login <name> --client-id <id> [--client-secret-stdin]` (specs/mcp-oauth-storage.md,
 * "Pre-registered client"): for a server without dynamic client registration. The client id is
 * written into the server's `oauth` settings (authorization code); the secret goes only into the
 * OS-backed credential store, never into a configuration file. Returns the updated record.
 */
export async function registerPreRegisteredClient(input: {
  record: McpServerRecord;
  clientId: string;
  secret: string | undefined;
  home: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}): Promise<McpServerRecord> {
  const refusal = loginRefusal(input.record);
  if (refusal) throw new McpConfigError(refusal);
  if (input.record.fromAgentsFile) {
    throw new McpConfigError(
      `“${input.record.name}” is defined in ${input.record.file}, which Orvlet only reads. Add it with orvlet mcp add, then log in.`,
    );
  }
  const previous = (input.record.entry.oauth ?? {}) as Record<string, unknown>;
  if (previous.clientSecret !== undefined) {
    throw new McpConfigError(
      `“${input.record.name}” keeps a client secret in ${input.record.file}. Remove it there; the secret now lives in the credential store.`,
    );
  }
  const entry = { ...input.record.entry, oauth: { ...previous, type: "authorization_code", clientId: input.clientId } };
  const parsed = OrvletConfigFileSchema.safeParse({ mcp: { servers: { [input.record.name]: entry } } });
  const config = parsed.success ? parsed.data.mcp?.servers?.[input.record.name] : undefined;
  if (!config) throw new McpConfigError(`The configuration of “${input.record.name}” is not valid.`);
  if (input.secret !== undefined) {
    const { storeMcpClientSecret } = await import("@orvlet/adapters/mcp");
    await storeMcpClientSecret({ name: input.record.name, config: config as McpServerConfig, secret: input.secret, env: input.env });
  }
  await writeScopeServer(mcpConfigLocation(input.record.scope, input.home, input.cwd), input.record.name, entry);
  return { ...input.record, entry };
}
