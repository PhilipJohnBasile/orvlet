// Fix with agent for a failed MCP server (specs/mcp-fix-with-agent.md): the prefilled, unsent task
// text. Secrets never reach it: values are redacted, environment variables and headers by name only.
import { redactSecretText, type OrvletMcpServer } from "@orvlet/shared";

export const MCP_FIX_TEXT_MAX_CHARS = 2_000;

function clip(text: string, max = MCP_FIX_TEXT_MAX_CHARS): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** Home folders become `~`, so paths stay usable for the diagnosis without naming the user. */
function homeRelative(text: string): string {
  return text.replace(/(^|[\s"'=:(])\/(?:Users|home)\/[^/\s"']+(?=\/|$|[\s"'])/gu, "$1~");
}

function redact(text: string | undefined): string {
  return text ? clip(redactSecretText(homeRelative(text)).trim()) : "";
}

/** A URL without its query, fragment or user information. */
function safeUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return redact(url.split(/[?#]/u)[0]);
  }
}

function names(value: unknown): string[] {
  return value && typeof value === "object" && !Array.isArray(value) ? Object.keys(value as Record<string, unknown>).sort() : [];
}

/** The file the server entry lives in. */
export function mcpServerConfigPath(server: OrvletMcpServer): string {
  if (server.file?.filePath) return homeRelative(server.file.filePath);
  const location = server.location;
  if (location) {
    const fileName = location.source === "orvlet" ? "config.json" : location.source === "agents" ? "mcp.json" : "";
    const directory = homeRelative(location.directoryPath.replace(/\/+$/u, ""));
    return fileName ? `${directory}/${fileName}` : directory;
  }
  if (server.scope === "workspace" && server.projectPath) return `${homeRelative(server.projectPath.replace(/\/+$/u, ""))}/.orvlet/config.json`;
  return "~/.orvlet/cli/config.json";
}

/** Whether the row offers Fix with agent: only a server whose start failed. */
export function canFixMcpServerWithAgent(server: OrvletMcpServer): boolean {
  return server.status === "error";
}

/** Restart is offered for a failed server that is still enabled (row 2504). */
export function canRestartMcpServer(server: OrvletMcpServer): boolean {
  return server.status === "error" && server.enabled !== false;
}

/** The diagnosis request for a new task; the user reviews and sends it. */
export function buildMcpFixWithAgentPrompt(server: OrvletMcpServer): string {
  const config = server.config;
  const lines = [`The MCP server "${server.name}" failed to start in Orvlet. Please find out why and explain it.`, ""];
  if (config.command) {
    lines.push(`Transport: stdio`);
    lines.push(`Command: ${redact([config.command, ...(config.args ?? [])].join(" "))}`);
    if (typeof config.cwd === "string" && config.cwd) lines.push(`Working folder: ${redact(config.cwd)}`);
    const env = names(config.env);
    if (env.length > 0) lines.push(`Environment variables (names only): ${env.join(", ")}`);
  } else if (typeof config.url === "string") {
    lines.push(`Transport: ${config.type ?? "http"}`);
    lines.push(`URL: ${safeUrl(config.url)}`);
    const headers = [...new Set([...names(config.headers), ...names(config.http_headers)])].sort();
    if (headers.length > 0) lines.push(`Headers (names only): ${headers.join(", ")}`);
  }
  lines.push(`Scope: ${server.scope === "workspace" ? "project" : "user"}`);
  lines.push(`Configuration file: ${mcpServerConfigPath(server)}`);
  const error = redact(server.error);
  if (error) lines.push("", "Error:", "```", error, "```");
  const stderr = redact(server.stderrTail);
  if (stderr) lines.push("", "Server error output (last part):", "```", stderr, "```");
  lines.push(
    "",
    "Check whether the command or URL is reachable and the configuration is valid. Ask me before installing anything or changing the configuration, and do not restart the server yourself.",
  );
  return lines.join("\n");
}
