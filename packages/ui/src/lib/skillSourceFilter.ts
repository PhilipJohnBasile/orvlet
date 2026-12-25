import type { OrvletProvider } from "@orvlet/shared";

type SkillSourceType = "orvlet" | "unknown";

function resolveSkillSourceType(skillPath: string): SkillSourceType {
  const normalized = skillPath.replaceAll("\\", "/").toLowerCase();
  if (normalized.includes("/.orvlet/skills/")) {
    return "orvlet";
  }
  if (normalized.includes("/.orvlet/cli/plugins/cache/")) {
    return "orvlet";
  }
  return "unknown";
}

const SKILL_ID_PROVIDER_RE = /^orvlet:/;

function isOrvletManagedSkill(skill: { id?: string; path: string; scope?: string; mcpServer?: string }): boolean {
  return (
    // The real path for plugin skills is the CLI plugin cache, not under `.orvlet/skills`.
    // The service is used to sign the source for scoping; the front-end filter should let it through, otherwise the `/` and `$` panels will miss plugin skills.
    // External MCP-served skills (`#3400`) carry `mcpServer` / `orvlet:mcp:` identity and enter the `/` panel via `resolveSlashMenuSkills`.
    Boolean(skill.mcpServer) ||
    skill.scope === "plugin" ||
    (typeof skill.id === "string" && SKILL_ID_PROVIDER_RE.test(skill.id)) ||
    resolveSkillSourceType(skill.path) === "orvlet"
  );
}

export function filterSkillsForProvider<T extends { path: string; id?: string; scope?: string; mcpServer?: string }>(
  skills: T[],
  _legacyProvider: OrvletProvider,
): T[] {
  return skills.filter(isOrvletManagedSkill);
}
