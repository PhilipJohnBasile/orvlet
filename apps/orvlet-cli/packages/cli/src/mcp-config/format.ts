// Output of `orvlet mcp list|get` (specs/headless-cli.md). Environment and header values are never
// printed, only their names.
import type { McpServerRecord } from "./config-files.js";

interface McpServerView {
  name: string;
  scope: string;
  file: string;
  enabled: boolean;
  type: string;
  command?: string;
  args?: string[];
  url?: string;
  envKeys?: string[];
  headerNames?: string[];
  oauth?: string;
}

function stringList(value: unknown): string[] | undefined {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}

function keysOf(value: unknown): string[] | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value) : undefined;
}

export function mcpServerView(record: McpServerRecord): McpServerView {
  const entry = record.entry;
  const type =
    typeof entry.type === "string" ? entry.type : typeof entry.url === "string" ? "http" : "stdio";
  const envKeys = keysOf(entry.env);
  const headerNames = keysOf(entry.headers ?? entry.http_headers);
  const oauth = entry.oauth && typeof entry.oauth === "object" ? (entry.oauth as { type?: unknown }).type : undefined;
  return {
    name: record.name,
    scope: record.scope,
    file: record.file,
    enabled: entry.enabled !== false,
    type,
    ...(typeof entry.command === "string" ? { command: entry.command } : {}),
    ...(stringList(entry.args)?.length ? { args: stringList(entry.args) } : {}),
    ...(typeof entry.url === "string" ? { url: entry.url } : {}),
    ...(envKeys?.length ? { envKeys } : {}),
    ...(headerNames?.length ? { headerNames } : {}),
    ...(typeof oauth === "string" ? { oauth } : {}),
  };
}

function target(view: McpServerView): string {
  return view.url ?? [view.command, ...(view.args ?? [])].filter(Boolean).join(" ");
}

export function formatMcpList(records: readonly McpServerRecord[], json: boolean): string {
  const views = records.map(mcpServerView);
  if (json) return `${JSON.stringify({ servers: views }, null, 2)}\n`;
  if (views.length === 0) return "No MCP servers are configured.\n";
  const rows = views.map((view) => [view.name, view.scope, view.type, view.enabled ? "enabled" : "disabled", target(view)]);
  const header = ["NAME", "SCOPE", "TYPE", "STATUS", "TARGET"];
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map((row) => (row[column] ?? "").length)));
  const line = (cells: readonly string[]) =>
    cells
      .map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column] ?? 0)))
      .join("  ")
      .trimEnd();
  return `${[line(header), ...rows.map(line)].join("\n")}\n`;
}

export function formatMcpGet(record: McpServerRecord, json: boolean): string {
  const view = mcpServerView(record);
  if (json) return `${JSON.stringify(view, null, 2)}\n`;
  const lines = [
    `${view.name}`,
    `  scope: ${view.scope}${record.fromAgentsFile ? " (read from .agents/mcp.json)" : ""}`,
    `  file: ${view.file}`,
    `  status: ${view.enabled ? "enabled" : "disabled"}`,
    `  type: ${view.type}`,
  ];
  if (view.url) lines.push(`  url: ${view.url}`);
  if (view.command) lines.push(`  command: ${view.command}`);
  if (view.args) lines.push(`  args: ${view.args.map((arg) => JSON.stringify(arg)).join(" ")}`);
  if (view.envKeys) lines.push(`  env: ${view.envKeys.map((key) => `${key}=…`).join(", ")}`);
  if (view.headerNames) lines.push(`  headers: ${view.headerNames.map((name) => `${name}: …`).join(", ")}`);
  if (view.oauth) lines.push(`  oauth: ${view.oauth}`);
  return `${lines.join("\n")}\n`;
}
