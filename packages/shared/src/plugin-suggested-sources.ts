/**
 * Suggested plugin, skill and MCP sources (specs/plugin-sources.md).
 *
 * This list is static application data. It is never fetched, refreshed or updated remotely and
 * rendering it performs no network request. Only entries marked `default: true` are registered
 * automatically (without a request, "Default marketplaces" in the spec; owner decision 2026-11-09).
 * Any other entry becomes a personal source only when the user presses Add, which runs the ordinary
 * add-source operation with `source`. Each entry was verified (repository exists, is maintained, has a clear license, and a
 * plugin from it was added, installed, loaded and removed through the Orvlet adapter) before listing.
 * Publishers are the authors of the listed content; listing does not imply their endorsement of
 * Orvlet or Orvlet's review of their content.
 */

export type SuggestedSourceContent = "plugins" | "skills" | "mcp";

export type SuggestedSourceKind = "plugin-marketplace" | "mcp-registry";

export interface SuggestedPluginSource {
  /** Stable key; for a plugin marketplace this is the id its manifest declares. */
  id: string;
  kind: SuggestedSourceKind;
  name: string;
  publisher: string;
  /** For plugin marketplaces: the GitHub `owner/repo` passed to the add-source operation. */
  source: string;
  /** Human-readable repository or registry page. Always https. */
  url: string;
  license: string;
  contents: readonly SuggestedSourceContent[];
  format: "Claude Code marketplace" | "MCP Registry";
  description: string;
  /**
   * Part of the default set (specs/plugin-sources.md, "Default marketplaces"): registered once as a
   * source labelled Default without any request. Only organization-published entries are defaults.
   */
  default?: boolean;
}

export const SUGGESTED_PLUGIN_SOURCES: readonly SuggestedPluginSource[] = [
  {
    id: "claude-plugins-official",
    default: true,
    kind: "plugin-marketplace",
    name: "Claude plugins directory",
    publisher: "Anthropic",
    source: "anthropics/claude-plugins-official",
    url: "https://github.com/anthropics/claude-plugins-official",
    license: "Apache-2.0 (listed plugins keep their own licenses)",
    contents: ["plugins", "skills", "mcp"],
    format: "Claude Code marketplace",
    description: "Curated directory of plugins from Anthropic and other publishers.",
  },
  {
    id: "knowledge-work-plugins",
    default: true,
    kind: "plugin-marketplace",
    name: "Knowledge work plugins",
    publisher: "Anthropic",
    source: "anthropics/knowledge-work-plugins",
    url: "https://github.com/anthropics/knowledge-work-plugins",
    license: "Apache-2.0 (partner plugins keep their own licenses)",
    contents: ["plugins", "skills", "mcp"],
    format: "Claude Code marketplace",
    description: "Role-based plugins for sales, finance, legal, support, data and more.",
  },
  {
    id: "anthropic-agent-skills",
    default: true,
    kind: "plugin-marketplace",
    name: "Agent Skills",
    publisher: "Anthropic",
    source: "anthropics/skills",
    url: "https://github.com/anthropics/skills",
    license: "Per skill: each skill folder carries its own license (Apache-2.0)",
    contents: ["skills"],
    format: "Claude Code marketplace",
    description: "Example and document skills (docx, pdf, pptx, xlsx) in the Agent Skills format.",
  },
  {
    id: "huggingface-skills",
    default: true,
    kind: "plugin-marketplace",
    name: "Hugging Face skills",
    publisher: "Hugging Face",
    source: "huggingface/skills",
    url: "https://github.com/huggingface/skills",
    license: "Apache-2.0",
    contents: ["skills"],
    format: "Claude Code marketplace",
    description: "Hugging Face Hub operations through the hf CLI.",
  },
  {
    id: "skills",
    default: true,
    kind: "plugin-marketplace",
    name: "Microsoft skills",
    publisher: "Microsoft",
    source: "microsoft/skills",
    url: "https://github.com/microsoft/skills",
    license: "MIT",
    contents: ["plugins", "skills", "mcp"],
    format: "Claude Code marketplace",
    description: "Skills and plugins for Azure SDKs, Azure and Microsoft AI Foundry.",
  },
  {
    id: "cloudflare",
    default: true,
    kind: "plugin-marketplace",
    name: "Cloudflare skills",
    publisher: "Cloudflare",
    source: "cloudflare/skills",
    url: "https://github.com/cloudflare/skills",
    license: "Apache-2.0",
    contents: ["skills", "mcp"],
    format: "Claude Code marketplace",
    description: "Skills for Workers, Durable Objects, Agents SDK and the Cloudflare platform.",
  },
  {
    id: "supabase-agent-skills",
    default: true,
    kind: "plugin-marketplace",
    name: "Supabase agent skills",
    publisher: "Supabase",
    source: "supabase/agent-skills",
    url: "https://github.com/supabase/agent-skills",
    license: "MIT",
    contents: ["skills", "mcp"],
    format: "Claude Code marketplace",
    description: "Supabase and Postgres best-practice skills.",
  },
  {
    id: "trailofbits",
    default: true,
    kind: "plugin-marketplace",
    name: "Trail of Bits skills",
    publisher: "Trail of Bits",
    source: "trailofbits/skills",
    url: "https://github.com/trailofbits/skills",
    license: "CC-BY-SA-4.0",
    contents: ["plugins", "skills"],
    format: "Claude Code marketplace",
    description: "Security research, auditing and vulnerability-detection plugins.",
  },
  {
    id: "superpowers-marketplace",
    kind: "plugin-marketplace",
    name: "Superpowers",
    publisher: "Jesse Vincent (community)",
    source: "obra/superpowers-marketplace",
    url: "https://github.com/obra/superpowers-marketplace",
    license: "MIT",
    contents: ["plugins", "skills"],
    format: "Claude Code marketplace",
    description: "Development-workflow skills: planning, TDD, debugging and code review.",
  },
  {
    id: "claude-code-workflows",
    kind: "plugin-marketplace",
    name: "Agents and workflows",
    publisher: "Seth Hobson (community)",
    source: "wshobson/agents",
    url: "https://github.com/wshobson/agents",
    license: "MIT",
    contents: ["plugins", "skills"],
    format: "Claude Code marketplace",
    description: "Subagents, commands and skills for many languages and workflows.",
  },
  {
    id: "mcp-registry",
    default: true,
    kind: "mcp-registry",
    name: "MCP Registry",
    publisher: "Model Context Protocol project",
    source: "https://registry.modelcontextprotocol.io",
    url: "https://registry.modelcontextprotocol.io",
    license: "Apache-2.0 (registry); servers keep their own licenses",
    contents: ["mcp"],
    format: "MCP Registry",
    description: "Official registry of MCP servers published by their authors.",
  },
];

export function listSuggestedPluginMarketplaces(): SuggestedPluginSource[] {
  return SUGGESTED_PLUGIN_SOURCES.filter((entry) => entry.kind === "plugin-marketplace");
}

/** The plugin marketplaces registered by default (not the MCP registry, which has nothing to register). */
export function listDefaultPluginMarketplaces(): SuggestedPluginSource[] {
  return SUGGESTED_PLUGIN_SOURCES.filter(
    (entry) => entry.kind === "plugin-marketplace" && entry.default === true,
  );
}

/** Version of the registration migration that offers the default set (`defaults.migrated` in known_marketplaces.json). */
export const DEFAULT_MARKETPLACES_MIGRATION_VERSION = 1;

/** The normalized `owner/repo` of a registered source, or null when it is not a GitHub source. */
export function registeredSourceGitHubRepo(source: RegisteredMarketplaceSourceLike): string | null {
  return readGitHubRepo(source);
}

/** A registered marketplace source as persisted (`{ source: "github", repo }`, `{ source: "git", url }`, ...). */
export type RegisteredMarketplaceSourceLike = Readonly<Record<string, unknown>>;

function normalizeGitHubRepo(value: string): string {
  return value
    .trim()
    .replace(/\.git$/iu, "")
    .replace(/\/+$/u, "")
    .toLowerCase();
}

function readGitHubRepo(source: RegisteredMarketplaceSourceLike): string | null {
  if (source.source === "github" && typeof source.repo === "string") {
    return normalizeGitHubRepo(source.repo);
  }
  if ((source.source === "git" || source.source === "url") && typeof source.url === "string") {
    const match = /^(?:https:\/\/(?:www\.)?github\.com\/|git@github\.com:)([^/]+\/[^/#?]+)/iu.exec(
      source.url.trim(),
    );
    return match?.[1] ? normalizeGitHubRepo(match[1]) : null;
  }
  return null;
}

/**
 * True when the suggested marketplace is already a registered source. Matching uses the registered
 * repository, not the marketplace name, so an unrelated source with the same name does not count.
 */
export function isSuggestedSourceRegistered(
  suggestion: Pick<SuggestedPluginSource, "kind" | "source">,
  registered: ReadonlyArray<{ source: RegisteredMarketplaceSourceLike }>,
): boolean {
  if (suggestion.kind !== "plugin-marketplace") return false;
  const wanted = normalizeGitHubRepo(suggestion.source);
  return registered.some((item) => readGitHubRepo(item.source) === wanted);
}
