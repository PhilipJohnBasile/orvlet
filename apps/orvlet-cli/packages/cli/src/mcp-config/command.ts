// `orvlet mcp add|remove|list|get|login` (specs/headless-cli.md, "MCP configuration"): edits the MCP
// configuration the app and the agent runtime read. Runs before any agent runtime is loaded.
import { resolve } from "node:path";
import {
  isProjectFolderTrusted,
  mcpConfigLocation,
  McpConfigError,
  readScopeServers,
  resolveHome,
  writeScopeServer,
  type McpConfigScope,
  type McpServerRecord,
} from "./config-files.js";
import { formatMcpGet, formatMcpList } from "./format.js";
import { registerPreRegisteredClient, runMcpLogin, runMcpLogout } from "./login.js";
import { runMcpCost } from "./cost.js";
import { MCP_CONFIG_USAGE, McpUsageError, parseMcpConfigCommand } from "./parse.js";

export const UNTRUSTED_PROJECT_MESSAGE =
  "This folder is not trusted. Open it in Orvlet and choose Trust, then try again.";

export interface McpConfigCommandContext {
  argv: readonly string[];
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
}

async function scopesToRead(
  scope: McpConfigScope | undefined,
  home: string,
  cwd: string,
): Promise<McpServerRecord[]> {
  const scopes: McpConfigScope[] = scope ? [scope] : ["project", "user"];
  const records: McpServerRecord[] = [];
  for (const each of scopes) records.push(...(await readScopeServers(mcpConfigLocation(each, home, cwd))));
  return records;
}

async function requireTrust(scope: McpConfigScope, home: string, cwd: string): Promise<void> {
  if (scope === "project" && !(await isProjectFolderTrusted(home, cwd))) {
    throw new McpConfigError(UNTRUSTED_PROJECT_MESSAGE);
  }
}

function findOne(records: readonly McpServerRecord[], name: string): McpServerRecord {
  const found = records.find((record) => record.name === name);
  if (!found) throw new McpConfigError(`No MCP server named “${name}”.`);
  return found;
}

export async function runMcpConfigCommand(context: McpConfigCommandContext): Promise<number> {
  if (context.argv.length === 0 || context.argv[0] === "--help" || context.argv[0] === "-h") {
    context.stdout.write(MCP_CONFIG_USAGE);
    return context.argv.length === 0 ? 1 : 0;
  }
  const home = resolveHome(context.env);
  const cwd = resolve(context.cwd);
  try {
    const command = parseMcpConfigCommand(context.argv);
    switch (command.action) {
      case "list": {
        context.stdout.write(formatMcpList(await scopesToRead(command.scope, home, cwd), command.json));
        return 0;
      }
      case "get": {
        const record = findOne(await scopesToRead(command.scope, home, cwd), command.name);
        context.stdout.write(formatMcpGet(record, command.json));
        return 0;
      }
      case "add": {
        await requireTrust(command.scope, home, cwd);
        const location = mcpConfigLocation(command.scope, home, cwd);
        const existing = (await readScopeServers(location)).find(
          (record) => record.name === command.name && !record.fromAgentsFile,
        );
        if (existing) {
          throw new McpConfigError(
            `A server named “${command.name}” already exists in ${existing.file}. Remove it first.`,
          );
        }
        const hidden = await writeScopeServer(location, command.name, command.entry);
        context.stdout.write(`Added “${command.name}” to ${location.orvletFile}.\n`);
        if (hidden.length > 0) {
          context.stderr.write(
            `Note: Orvlet reads ${location.agentsFile} only while ${location.orvletFile} has no servers, so it no longer uses: ${hidden.join(", ")}.\n`,
          );
        }
        return 0;
      }
      case "remove": {
        await requireTrust(command.scope, home, cwd);
        const location = mcpConfigLocation(command.scope, home, cwd);
        const record = (await readScopeServers(location)).find((each) => each.name === command.name);
        if (!record) throw new McpConfigError(`No ${command.scope} MCP server named “${command.name}”.`);
        if (record.fromAgentsFile) {
          throw new McpConfigError(
            `“${command.name}” is defined in ${record.file}, which Orvlet only reads. Edit that file to remove it.`,
          );
        }
        await writeScopeServer(location, command.name, undefined);
        context.stdout.write(`Removed “${command.name}” from ${location.orvletFile}.\n`);
        return 0;
      }
      case "login": {
        const record = findOne(await scopesToRead(command.scope, home, cwd), command.name);
        await requireTrust(record.scope, home, cwd);
        const registered = command.clientId
          ? await registerPreRegisteredClient({
              record,
              clientId: command.clientId,
              secret: command.clientSecretStdin ? await readClientSecret(context) : undefined,
              home,
              cwd,
              env: context.env,
            })
          : undefined;
        await runMcpLogin({
          record: registered ?? record,
          openBrowser: command.openBrowser,
          env: context.env,
          cwd,
          stderr: context.stderr,
          version: context.version,
        });
        context.stdout.write(`Signed in to “${command.name}”.\n`);
        return 0;
      }
      case "cost": {
        const record = findOne(await scopesToRead(command.scope, home, cwd), command.name);
        context.stdout.write(
          await runMcpCost({ record, cli: command.cli, json: command.json, env: context.env, cwd, version: context.version }),
        );
        return 0;
      }
      case "logout": {
        const record = findOne(await scopesToRead(command.scope, home, cwd), command.name);
        const removed = await runMcpLogout({ record, env: context.env });
        context.stdout.write(
          removed > 0
            ? `Signed out of “${command.name}” (${removed} saved sign-in record${removed === 1 ? "" : "s"} removed). The next connection signs in again.\n`
            : `“${command.name}” had no saved sign-in; nothing was removed.\n`,
        );
        return 0;
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    context.stderr.write(`${message}\n`);
    if (error instanceof McpUsageError) context.stderr.write(`\n${MCP_CONFIG_USAGE}`);
    return 1;
  }
}

/** The client secret: standard input, else ORVLET_MCP_CLIENT_SECRET; never a command-line argument. */
async function readClientSecret(context: McpConfigCommandContext): Promise<string> {
  const fromEnv = context.env.ORVLET_MCP_CLIENT_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  const secret = Buffer.concat(chunks).toString("utf8").trim();
  if (!secret) throw new McpConfigError("No client secret was given on standard input.");
  return secret;
}
