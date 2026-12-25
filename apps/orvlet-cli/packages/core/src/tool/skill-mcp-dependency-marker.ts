// The Skill tool's MCP dependency marker (specs/skill-mcp-dependencies.md, "When a skill is used").
// Pure: formatting the marker and reading it back from the transcript to load deferred tools.

export const SKILL_MCP_SERVER_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const SKILL_MCP_DEPENDENCIES_PATTERN = /<skill_mcp_dependencies servers="([^"]*)"/g;

export interface SkillMcpDependencyNames {
  source: "agents/orvlet.yaml" | "agents/openai.yaml";
  servers: string[];
}

/** How MCP tool names spell a server (`mcp__<server>__<tool>`). */
export function sanitizeMcpServerNameForTools(name: string): string {
  const sanitized = name.replace(/[^a-zA-Z0-9_-]/g, "_").replace(/_+/g, "_");
  return sanitized.length > 0 ? sanitized : "unknown";
}

/** The marker and note the Skill tool appends; the runtime reads the marker back from the transcript. */
export function formatSkillMcpDependencies(dependencies: SkillMcpDependencyNames): string {
  const list = dependencies.servers.join(", ");
  return [
    `<skill_mcp_dependencies servers="${dependencies.servers.join(",")}" source="${dependencies.source}"/>`,
    `This skill uses the MCP server${dependencies.servers.length === 1 ? "" : "s"} ${list}. Their tools are available in this task when those servers are connected.`,
    "If a tool of one of them is missing, tell the user this skill needs that server: they can review and install it from Settings → Skills (this skill's details) and enable it in Settings → MCP. Do not configure MCP servers yourself.",
  ].join("\n");
}

/** Deferrable tools of the servers named in a Skill result, in the order of `deferrableNames`. */
export function skillDependencyToolNames(text: string, deferrableNames: Iterable<string>): string[] {
  const prefixes: string[] = [];
  // Only the marker the Skill tool appends after the skill's content counts: the skill body (the
  // part up to the last closing tag) is untrusted text and could contain a marker of its own.
  const closing = text.lastIndexOf("</skill_content>");
  if (closing < 0) return [];
  const appended = text.slice(closing + "</skill_content>".length);
  for (const match of appended.matchAll(SKILL_MCP_DEPENDENCIES_PATTERN)) {
    for (const server of match[1]!.split(",")) {
      if (SKILL_MCP_SERVER_NAME.test(server)) prefixes.push(`mcp__${sanitizeMcpServerNameForTools(server)}__`);
    }
  }
  if (prefixes.length === 0) return [];
  return [...deferrableNames].filter((name) => prefixes.some((prefix) => name.startsWith(prefix)));
}
