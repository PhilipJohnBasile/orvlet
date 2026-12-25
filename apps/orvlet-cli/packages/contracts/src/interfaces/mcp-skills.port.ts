// MCP 2.x Prompts, Completions, and SEP-2640 Skills port types (specs/mcp-resources.md, specs/mcp-skills-extension.md).

export interface McpGetPromptRequest {
  serverName: string;
  name: string;
  arguments?: Record<string, string>;
}

export interface McpPromptMessage {
  role: "user" | "assistant";
  content: Record<string, unknown>;
}

export interface McpPromptResult {
  description?: string;
  messages: McpPromptMessage[];
}

export type McpCompletionRef =
  | { type: "ref/prompt"; name: string }
  | { type: "ref/resource"; uri: string };

export interface McpCompleteRequest {
  serverName: string;
  ref: McpCompletionRef;
  argument: { name: string; value: string };
  context?: { arguments?: Record<string, string> };
}

export interface McpCompleteResult {
  /** The server advertised the `completions` capability. */
  supported: boolean;
  values: string[];
  total?: number;
  hasMore?: boolean;
}

/** One file entry of a skill served through `io.modelcontextprotocol/skills` (SEP-2640). */
export interface McpSkillResourceEntry {
  uri: string;
  mimeType?: string;
  size: number;
  digest: string;
}

/** One skill entry from `skills/list` or `skills/get` (specs/mcp-skills-extension.md). */
export interface McpSkillDescriptor {
  serverName: string;
  uri: string;
  name: string;
  description: string;
  frontmatter: Record<string, unknown>;
  resources: McpSkillResourceEntry[] | "dynamic";
}

export interface McpListSkillsRequest {
  /** One server; omitted lists every connected server that advertises `io.modelcontextprotocol/skills`. */
  serverName?: string;
  cursor?: string;
}

export interface McpSkillListing {
  skills: McpSkillDescriptor[];
  nextCursor?: string;
  ttlMs?: number;
  cacheScope?: "public" | "private";
  errors: Array<{ serverName: string; error: string }>;
}

export interface McpGetSkillRequest {
  serverName: string;
  uri: string;
}

export interface McpGetSkillResult {
  skill: McpSkillDescriptor;
  ttlMs?: number;
  cacheScope?: "public" | "private";
}

export interface McpReadSkillFileRequest {
  serverName: string;
  /** The skill entry returned by `listSkills` or `getSkill` (its `SKILL.md` URI and digests). */
  skill: McpSkillDescriptor;
  /** Relative path under the skill root (e.g. `references/GUIDE.md`) or absolute URI; defaults to `SKILL.md`. */
  ref?: string;
}

export interface McpSkillFile {
  uri: string;
  mimeType?: string;
  bytes: Uint8Array;
  text?: string;
  verified: boolean;
  frontmatter?: Record<string, unknown>;
  body?: string;
}

export interface McpSkillDirectoryEntry {
  uri: string;
  name: string;
  mimeType?: string;
  title?: string;
  description?: string;
  size?: number;
}

export interface McpReadSkillDirectoryRequest {
  serverName: string;
  uri: string;
}

export interface McpSkillDirectoryListing {
  supported: boolean;
  resources: McpSkillDirectoryEntry[];
  ttlMs?: number;
  cacheScope?: "public" | "private";
}
