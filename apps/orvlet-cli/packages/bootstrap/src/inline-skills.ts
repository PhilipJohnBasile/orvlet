// In-code skills of an SDK session (specs/sdk-inline-skills.md): kept in memory for one open
// session, listed and loaded beside the folder skills, never written to disk.
import type { SkillContent, SkillMetadata, SkillPort } from "@orvlet/contracts";

export interface InlineSkillDefinition {
  name: string;
  description: string;
  body: string;
}

export const INLINE_SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/u;
export const INLINE_SKILL_MAX_COUNT = 64;
export const INLINE_SKILL_MAX_DESCRIPTION = 1_024;
export const INLINE_SKILL_MAX_BODY = 100_000;

function inlineMetadata(skill: InlineSkillDefinition): SkillMetadata {
  return {
    name: skill.name,
    description: skill.description,
    path: `sdk:${skill.name}`,
    directory: "",
    rootPath: "",
    scope: "system",
    source: "sdk",
    safeToAutoLoad: false,
    frontmatterKeys: ["name", "description"],
  };
}

/**
 * Adds in-code skills to `base` (or serves them alone when skills on disk are unavailable). A name
 * that a folder skill also uses is never served from code: the session creator rejects that clash
 * before the session starts, and this port keeps the folder skill if one appears later.
 */
export function withInlineSkills(
  base: SkillPort | undefined,
  skills: readonly InlineSkillDefinition[],
): SkillPort | undefined {
  if (skills.length === 0) return base;
  const byName = new Map(skills.map((skill) => [skill.name, skill]));
  return {
    async discoverSkills(request, options) {
      const outcome = base
        ? await base.discoverSkills(request, options)
        : { skills: [], diagnostics: [], totalDiscovered: 0 };
      const taken = new Set(outcome.skills.map((skill) => skill.name));
      const added = skills.filter((skill) => !taken.has(skill.name)).map(inlineMetadata);
      return {
        ...outcome,
        skills: [...outcome.skills, ...added],
        totalDiscovered: outcome.totalDiscovered + added.length,
      };
    },
    async loadSkill(request, options) {
      const inline = byName.get(request.name);
      if (inline && base) {
        const outcome = await base.discoverSkills(
          {
            workingDirectory: request.workingDirectory,
            ...(request.roots ? { roots: request.roots } : {}),
            ...(request.additionalRoots ? { additionalRoots: request.additionalRoots } : {}),
            ...(request.trace ? { trace: request.trace } : {}),
          },
          options,
        );
        if (outcome.skills.some((skill) => skill.name === request.name)) {
          return await base.loadSkill(request, options);
        }
      }
      if (!inline) {
        if (!base) throw new Error(`Skill not found: ${request.name}`);
        return await base.loadSkill(request, options);
      }
      const limit = request.maxBytes ?? INLINE_SKILL_MAX_BODY;
      const bytes = Buffer.byteLength(inline.body, "utf8");
      const content =
        bytes > limit ? Buffer.from(inline.body, "utf8").subarray(0, limit).toString("utf8") : inline.body;
      const loaded: SkillContent = {
        metadata: inlineMetadata(inline),
        content,
        baseDirectory: "",
        bytesRead: Math.min(bytes, limit),
        sizeBytes: bytes,
        truncated: bytes > limit,
      };
      return loaded;
    },
  };
}
