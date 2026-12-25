// Skills inherited from other agent tools (specs/config-inheritance.md): the runtime's skill port
// adds the Host-resolved skill folders after Orvlet's own roots for discovery and loading.

import type { SkillPort, SkillRoot } from "@orvlet/contracts";
import type { InheritedContextBundle } from "@orvlet/shared/config-inheritance";

const INHERITED_SKILL_PRIORITY = 1_000_000;

export function withInheritedSkillRoots(
  port: SkillPort | undefined,
  bundle: InheritedContextBundle | undefined,
): SkillPort | undefined {
  if (!port || !bundle || bundle.skills.length === 0) return port;
  const additionalRoots: SkillRoot[] = bundle.skills.map((skill, index) => ({
    path: skill.directory,
    scope: "project",
    source: "agents",
    priority: INHERITED_SKILL_PRIORITY + index,
  }));
  return {
    discoverSkills: (request, options) =>
      port.discoverSkills(
        { ...request, additionalRoots: [...(request.additionalRoots ?? []), ...additionalRoots] },
        options,
      ),
    loadSkill: (request, options) =>
      port.loadSkill(
        { ...request, additionalRoots: [...(request.additionalRoots ?? []), ...additionalRoots] },
        options,
      ),
  };
}
