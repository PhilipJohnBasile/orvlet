// `orvlet mcp cost <name>` (specs/mcp-cli-token-cost.md): the context tokens of a configured MCP
// server's tool schemas against the help text of an equivalent, already installed CLI. Local only,
// and it only reports: no configuration is changed.
import { execFile } from "node:child_process";
import { isIP } from "node:net";
import type { McpServerConfig } from "@orvlet/contracts";
import { OrvletConfigFileSchema } from "@orvlet/adapters/config";
import { McpConfigError, type McpServerRecord } from "./config-files.js";
import { McpUsageError } from "./parse.js";

export const MCP_COST_CLI_HELP_TIMEOUT_MS = 5_000;
export const MCP_COST_CLI_HELP_MAX_BYTES = 512 * 1024;
const LARGEST_TOOLS = 3;
const CLI_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/u;

/** Well-known server names and commands, and the CLI that does the same job. */
export const MCP_CLI_EQUIVALENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/github/iu, "gh"],
  [/(^|[^a-z])git([^a-z]|$)/iu, "git"],
  [/docker/iu, "docker"],
  [/kube|k8s/iu, "kubectl"],
  [/(^|[^a-z])aws([^a-z]|$)/iu, "aws"],
  [/gcloud/iu, "gcloud"],
  [/azure/iu, "az"],
  [/postgres|psql/iu, "psql"],
  [/sqlite/iu, "sqlite3"],
  [/redis/iu, "redis-cli"],
  [/terraform/iu, "terraform"],
];

export interface McpCostReport {
  server: string;
  scope: string;
  tools: number;
  schemaTokens: number;
  largestTools: Array<{ name: string; tokens: number }>;
  cli?: string;
  cliInstalled: boolean;
  cliHelpTokens?: number;
  verdict: "redundant" | "keep";
  suggestion?: string;
}

export function isLoopbackUrl(value: string): boolean {
  let host: string;
  try {
    host = new URL(value).hostname.toLowerCase().replace(/^\[|\]$/gu, "");
  } catch {
    return false;
  }
  if (host === "localhost" || host === "::1") return true;
  return isIP(host) === 4 && host.startsWith("127.");
}

export function equivalentCli(record: McpServerRecord): string | undefined {
  const command = typeof record.entry.command === "string" ? record.entry.command.split("/").pop() ?? "" : "";
  for (const [pattern, cli] of MCP_CLI_EQUIVALENTS) {
    if (pattern.test(record.name) || pattern.test(command)) return cli;
  }
  return undefined;
}

/** The help text of `cli`, or undefined when it is not installed, times out or prints nothing. */
export function readCliHelp(cli: string, env: NodeJS.ProcessEnv, cwd: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      cli,
      ["--help"],
      { env, cwd, timeout: MCP_COST_CLI_HELP_TIMEOUT_MS, maxBuffer: MCP_COST_CLI_HELP_MAX_BYTES, encoding: "utf8" },
      (error, stdout, stderr) => {
        const code = (error as NodeJS.ErrnoException | null)?.code;
        if (code === "ENOENT" || code === "EACCES") return resolve(undefined);
        if (error && (error as { killed?: boolean }).killed) return resolve(undefined);
        const text = (stdout.trim() ? stdout : stderr).trim();
        resolve(text || undefined);
      },
    );
  });
}

export function disableSuggestion(record: McpServerRecord): string {
  const edit = record.fromAgentsFile
    ? `${record.file} is read only; add the server with orvlet mcp add, then disable it`
    : `set "enabled": false for "${record.name}" in ${record.file}`;
  return `Its CLI is installed and cheaper in context. To stop loading the server: ${edit}, or run orvlet mcp remove ${record.name} --scope ${record.scope}.`;
}

async function measureServer(record: McpServerRecord, input: { env: NodeJS.ProcessEnv; cwd: string; version: string }) {
  const parsed = OrvletConfigFileSchema.safeParse({ mcp: { servers: { [record.name]: record.entry } } });
  const config = parsed.success ? parsed.data.mcp?.servers?.[record.name] : undefined;
  if (!config) throw new McpConfigError(`The configuration of “${record.name}” is not valid.`);
  const url = (config as { url?: string }).url;
  if ((config as { type?: string }).type !== "stdio" && url !== undefined && !isLoopbackUrl(url)) {
    throw new McpConfigError(
      `“${record.name}” is a remote server (${new URL(url).host}). This command uses no network, so it only measures command servers and loopback URLs.`,
    );
  }
  const { createMcpAdapter } = await import("@orvlet/adapters/mcp");
  const { estimateToolSchemaTokens } = await import("@orvlet/core");
  const adapter = createMcpAdapter({ clientName: "orvlet", clientVersion: input.version, env: input.env, workingDirectory: input.cwd });
  try {
    const status = await adapter.connectServer(record.name, { ...(config as McpServerConfig), enabled: true } as McpServerConfig);
    if (status.status !== "connected") {
      throw new McpConfigError(`Could not connect to “${record.name}” (${status.failureKind ?? status.status}).`);
    }
    const tools = (await adapter.listTools()).filter((tool) => tool.serverName === record.name);
    const measured = tools.map((tool) => ({
      name: tool.toolName,
      tokens: estimateToolSchemaTokens({
        name: tool.name ?? tool.toolName,
        description: tool.description ?? "",
        inputSchema: tool.inputSchema ?? { type: "object" },
      } as Parameters<typeof estimateToolSchemaTokens>[0]),
    }));
    return measured;
  } finally {
    await adapter.close().catch(() => undefined);
  }
}

export async function buildMcpCostReport(input: {
  record: McpServerRecord;
  cli: string | undefined;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
}): Promise<McpCostReport> {
  const { record } = input;
  if (input.cli !== undefined && !CLI_NAME_PATTERN.test(input.cli)) {
    throw new McpUsageError("--cli takes a bare command name that is on PATH, not a path or a command line.");
  }
  const measured = await measureServer(record, input);
  const { estimateTokens } = await import("@orvlet/core");
  const schemaTokens = measured.reduce((sum, tool) => sum + tool.tokens, 0);
  const cli = input.cli ?? equivalentCli(record);
  const help = cli ? await readCliHelp(cli, input.env, input.cwd) : undefined;
  const cliHelpTokens = help === undefined ? undefined : estimateTokens(help);
  const redundant = cliHelpTokens !== undefined && cliHelpTokens < schemaTokens;
  return {
    server: record.name,
    scope: record.scope,
    tools: measured.length,
    schemaTokens,
    largestTools: [...measured].sort((a, b) => b.tokens - a.tokens).slice(0, LARGEST_TOOLS),
    ...(cli ? { cli } : {}),
    cliInstalled: help !== undefined,
    ...(cliHelpTokens !== undefined ? { cliHelpTokens } : {}),
    verdict: redundant ? "redundant" : "keep",
    ...(redundant ? { suggestion: disableSuggestion(record) } : {}),
  };
}

export function formatMcpCostReport(report: McpCostReport): string {
  const lines = [
    `Server: ${report.server} (${report.scope})`,
    `Tools: ${report.tools}, about ${report.schemaTokens} tokens of schemas`,
    ...report.largestTools.map((tool) => `  ${tool.name}: ${tool.tokens}`),
    report.cli === undefined
      ? "Equivalent CLI: none known (pass --cli <command> to compare)"
      : report.cliInstalled
        ? `Equivalent CLI: ${report.cli}, help text about ${report.cliHelpTokens} tokens (top-level help; a lower bound)`
        : `Equivalent CLI: ${report.cli} is not installed`,
    `Verdict: ${report.verdict}`,
    ...(report.suggestion ? [report.suggestion] : []),
    "Token counts are estimates.",
    "",
  ];
  return lines.join("\n");
}

export async function runMcpCost(input: {
  record: McpServerRecord;
  cli: string | undefined;
  json: boolean;
  env: NodeJS.ProcessEnv;
  cwd: string;
  version: string;
}): Promise<string> {
  const report = await buildMcpCostReport(input);
  return input.json ? `${JSON.stringify(report)}\n` : formatMcpCostReport(report);
}
