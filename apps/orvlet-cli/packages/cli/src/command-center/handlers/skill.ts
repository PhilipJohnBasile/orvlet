import type { TuiSubmitPromptResult } from "@orvlet/tui";
import type {
  CommandCenterDeps,
  CommandCenterSkill,
  CommandCenterSkillListOutcome,
} from "../types.js";

export async function handleSkillListCommand(
  deps: CommandCenterDeps,
): Promise<TuiSubmitPromptResult> {
  if (!deps.listSkills) {
    return {
      mode: deps.getMode?.(),
      response: "Skill listing is not available in this client.",
    };
  }

  try {
    const outcome = await deps.listSkills();
    return {
      mode: deps.getMode?.(),
      response: formatCommandCenterSkillList(outcome),
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      mode: deps.getMode?.(),
      response: `Unable to list skills: ${message}`,
    };
  }
}

function formatCommandCenterSkillList(outcome: CommandCenterSkillListOutcome): string {
  if (outcome.skills.length === 0) {
    return "No skills found.";
  }

  const lines = [`Available skills (${outcome.skills.length})`];
  for (const skill of outcome.skills) {
    const alias = skill.qualifiedName ? `; alias ${skill.name}` : "";
    const title = skill.interface?.displayName ? `${skill.interface.displayName} — ` : "";
    lines.push(`- ${title}${formatCommandCenterSkillName(skill)} (${skill.scope}/${skill.source}${alias})`);
    lines.push(`  ${formatCommandCenterSkillDescription(skill)}`);
    lines.push(`  ${skill.path}`);
  }
  lines.push("", "Use /skill <name> [task] to load one.");
  return lines.join("\n");
}

function formatCommandCenterSkillDescription(skill: CommandCenterSkill): string {
  const base = skill.interface?.shortDescription ?? skill.description;
  const text = skill.whenToUse ? `${base} ${skill.whenToUse}` : base;
  return skill.interface?.defaultPrompt ? `${text} Try: ${skill.interface.defaultPrompt}` : text;
}

function formatCommandCenterSkillName(skill: CommandCenterSkill): string {
  return skill.qualifiedName ?? skill.name;
}

/** At most this many skills lead one message (specs/tui-v508-terminal-additions.md). */
export const MAX_SKILLS_PER_MESSAGE = 6;

/**
 * `/skill a,b[,…] [task]`: the skill names in order, or the refusal to show. Names are checked
 * against the session's skill catalog when the client can list skills.
 */
export async function resolveSkillNames(
  skillField: string,
  deps: Pick<CommandCenterDeps, "listSkills">,
): Promise<{ names: string[] } | { refusal: string }> {
  const names = skillField.split(",").map((name) => name.trim());
  if (names.some((name) => name.length === 0)) return { refusal: "Usage: /skill <name>[,<name>…] [task]" };
  if (names.length > MAX_SKILLS_PER_MESSAGE) {
    return { refusal: "At most six skills can be used in one message." };
  }
  if (new Set(names.map((name) => name.toLowerCase())).size !== names.length) return { refusal: "List each skill once." };
  if (names.length > 1 && deps.listSkills) {
    let known: Set<string>;
    try {
      const outcome = await deps.listSkills();
      known = new Set(
        outcome.skills.flatMap((skill) => [skill.name, skill.qualifiedName].filter((name): name is string => Boolean(name))),
      );
    } catch (error) {
      return { refusal: `Unable to list skills: ${error instanceof Error ? error.message : String(error)}` };
    }
    const unknown = names.find((name) => !known.has(name));
    if (unknown) return { refusal: `No skill named ${unknown} is available. Use /skill to list skills.` };
  }
  return { names };
}
