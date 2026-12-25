// Reading a Skill tool result for its collapsed card (specs/change-review.md, row 2183). The
// Skill handler wraps the body as `<skill_content name="…">` + `# Skill: …` + frontmatter-bearing
// content + a trailing `Base directory for this skill: …` line. Only the card fields are read
// here; the body is never rendered in the transcript.

export interface SkillToolOutputInfo {
  name: string;
  description?: string;
  baseDirectory?: string;
  /** Absolute path of the skill file, when the skill has a base directory. */
  filePath?: string;
}

const SKILL_CONTENT_NAME = /<skill_content name="([^"]+)">/u;
const BASE_DIRECTORY_LINE = /^Base directory for this skill: (.+)$/mu;
const FRONTMATTER_DESCRIPTION = /^description:\s*(.+)$/mu;

function stripWrappingQuotes(value: string): string {
  const trimmed = value.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/** The display fields for a Skill call: its input name, refined by the result when present. */
export function parseSkillToolInfo(input: unknown, outputText: string | undefined): SkillToolOutputInfo {
  const inputName =
    typeof input === "object" && input !== null && "skill" in input
      ? String((input as { skill?: unknown }).skill ?? "").trim()
      : "";
  if (!outputText) return { name: inputName };
  const name = SKILL_CONTENT_NAME.exec(outputText)?.[1]?.trim() || inputName;
  const rawDescription = FRONTMATTER_DESCRIPTION.exec(outputText)?.[1];
  const description = rawDescription ? stripWrappingQuotes(rawDescription) : "";
  const baseDirectory = BASE_DIRECTORY_LINE.exec(outputText)?.[1]?.trim();
  return {
    name,
    ...(description ? { description } : {}),
    ...(baseDirectory
      ? { baseDirectory, filePath: `${baseDirectory.replace(/[\\/]+$/u, "")}/SKILL.md` }
      : {}),
  };
}
