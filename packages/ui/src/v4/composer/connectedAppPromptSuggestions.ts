// Prompt suggestions from connected apps (specs/prompt-suggestions.md, "From connected apps"):
// enabled local Apple data connectors (specs/apple-connectors.md) and the project's MCP servers.
// These helpers map availability to prompt text; they never read app content or run a connector.
import {
  APPLE_CONNECTOR_IDS,
  normalizeAppleConnectorIds,
  type AppleConnectorsStatus,
  type AppleConnectorId,
} from "@orvlet/shared";

export const MAX_EMPTY_COMPOSER_SUGGESTIONS = 4;
const MAX_CONNECTED_APP_SUGGESTIONS_WHEN_PROJECT_EXISTS = 2;

const CONNECTOR_PROMPTS: Record<AppleConnectorId, string> = {
  calendar: "Summarize today's Calendar events and highlight anything I should prepare for",
  reminders: "Show my overdue Reminders and suggest how to prioritize them",
  contacts: "Find the contact details for someone I need to reach",
  notes: "Find a note about a topic I provide",
  mail: "Find recent email about a topic I provide",
  messages: "Summarize recent Messages conversations and list any unanswered questions",
  maps: "Find places for a need I describe using Maps",
  music: "Tell me what is playing in Music",
  shortcuts: "List my available Shortcuts and suggest which fits a task I describe",
};

/** Suggests prompts only for enabled connectors whose local helper and permission are ready. */
export function connectedAppPromptSuggestions(
  enabledConnectors: readonly unknown[] | undefined,
  status: Pick<AppleConnectorsStatus, "supported" | "helperAvailable" | "authorization"> | null | undefined,
): string[] {
  if (status?.supported !== true || status.helperAvailable !== true || !status.authorization) return [];
  return normalizeAppleConnectorIds(enabledConnectors)
    .filter((connector) => status.authorization?.[connector] === "granted")
    .filter((connector) => APPLE_CONNECTOR_IDS.includes(connector))
    .map((connector) => CONNECTOR_PROMPTS[connector]);
}

const MCP_NAME_MAX_CHARS = 60;
const MCP_OFFERED_STATUSES: ReadonlySet<string> = new Set(["connected", "disconnected"]);

/**
 * One prompt per MCP server of the project, sorted by name, from the status-only list. Servers that
 * are connecting, disabled, failed or untrusted are not offered. Only the user's own server label is
 * used (control characters removed, at most 60 characters).
 */
export function mcpConnectorPromptSuggestions(
  statuses: Readonly<Record<string, { status: string }>> | null | undefined,
): string[] {
  const suggestions: string[] = [];
  for (const name of Object.keys(statuses ?? {}).sort((left, right) => left.localeCompare(right))) {
    if (!MCP_OFFERED_STATUSES.has(statuses?.[name]?.status ?? "")) continue;
    const label = name.replace(/\p{Cc}/gu, " ").replace(/\s+/gu, " ").trim().slice(0, MCP_NAME_MAX_CHARS).trim();
    if (!label) continue;
    const text = `Show what the "${label.replaceAll('"', "'")}" connector can do and suggest a useful first step for this project`;
    if (!suggestions.includes(text)) suggestions.push(text);
  }
  return suggestions;
}

/**
 * True when the project's own MCP configuration lists a server that is not turned off. Reading the files starts no
 * agent process, so the status lane is only started for a project that has something to report (row 2842).
 */
export function hasConfiguredMcpServers(servers: readonly { enabled?: boolean }[] | null | undefined): boolean {
  return (servers ?? []).some((server) => server.enabled !== false);
}

/** One Apple prompt, then one MCP prompt, then the rest of each, so neither source hides the other. */
export function interleaveConnectedAppSuggestions(apple: readonly string[], mcp: readonly string[]): string[] {
  return [...apple.slice(0, 1), ...mcp.slice(0, 1), ...apple.slice(1), ...mcp.slice(1)];
}

/** Combines sources without letting a full project list hide every connected-app prompt. */
export function emptyComposerPromptSuggestions(
  projectSuggestions: readonly string[],
  appSuggestions: readonly string[],
): string[] {
  const projects = [...new Set(projectSuggestions)];
  const projectSet = new Set(projects);
  const apps = [...new Set(appSuggestions)].filter((suggestion) => !projectSet.has(suggestion));
  const preferredAppCount = Math.min(
    apps.length,
    projects.length > 0 ? MAX_CONNECTED_APP_SUGGESTIONS_WHEN_PROJECT_EXISTS : MAX_EMPTY_COMPOSER_SUGGESTIONS,
  );
  const projectCount = Math.min(projects.length, MAX_EMPTY_COMPOSER_SUGGESTIONS - preferredAppCount);
  const overflowAppCount = Math.min(
    apps.length - preferredAppCount,
    MAX_EMPTY_COMPOSER_SUGGESTIONS - preferredAppCount - projectCount,
  );
  return [
    ...projects.slice(0, projectCount),
    ...apps.slice(0, preferredAppCount + overflowAppCount),
  ].slice(0, MAX_EMPTY_COMPOSER_SUGGESTIONS);
}
