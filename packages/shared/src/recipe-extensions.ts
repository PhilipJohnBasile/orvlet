// Recipe extensions (specs/recipes.md, "Extensions"): how an extension becomes the task's MCP server
// and how the launch dialog and the link sheet describe it.
import type { OrvletAgentMcpServer } from "./mcp.js";
import type { RecipeExtension } from "./recipes.js";
import { displayServerCommand, displayServerEnvValue, escapeUnsafeDisplayText } from "./server-env-policy.js";

/** A recipe extension as the MCP server the task is created with. */
export function recipeExtensionToMcpServer(extension: RecipeExtension): OrvletAgentMcpServer {
  if ("command" in extension) {
    return {
      name: extension.name,
      command: extension.command,
      args: extension.args ?? [],
      env: Object.entries(extension.env ?? {}).map(([name, value]) => ({ name, value })),
    };
  }
  return { name: extension.name, type: extension.transport ?? "http", url: extension.url, headers: [] };
}

/**
 * One line per extension, as the launch dialog and the link sheet show it: the command and its
 * arguments as a quoted list, every environment variable with its value (masked when the name
 * looks secret), or the URL; control and text-direction characters are shown escaped.
 */
export function describeRecipeExtension(extension: RecipeExtension): string {
  const name = escapeUnsafeDisplayText(extension.name);
  if ("command" in extension) {
    const env = Object.entries(extension.env ?? {}).map(([key, value]) => `${key}=${displayServerEnvValue(key, value)}`);
    return `${name}: ${displayServerCommand(extension.command, extension.args ?? [])}${env.length ? ` env: ${env.join(", ")}` : ""}`;
  }
  return `${name}: ${escapeUnsafeDisplayText(extension.url)} (${extension.transport ?? "http"})`;
}
