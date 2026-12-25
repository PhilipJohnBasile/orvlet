// Skill metadata file (specs/skill-run-settings.md, "Skill metadata file", row 1888): a skill may
// ship `agents/orvlet.json` next to its SKILL.md with the display name, short description, icon,
// brand colour and a default prompt the skill picker shows. Everything is bounded display text;
// nothing in it runs or widens what the skill may do.

export const SKILL_INTERFACE_FILE = "agents/orvlet.json";
export const SKILL_INTERFACE_MAX_BYTES = 16 * 1024;

export interface SkillInterface {
  displayName?: string;
  shortDescription?: string;
  /** A path inside the skill folder (an image) or a short symbol such as an emoji. */
  icon?: string;
  /** `#RGB` or `#RRGGBB`. */
  brandColor?: string;
  defaultPrompt?: string;
}

const LIMITS = { displayName: 64, shortDescription: 256, icon: 256, defaultPrompt: 1000 } as const;
const COLOR = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/u;

function text(value: unknown, limit: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const cleaned = value.replace(/[\p{Cc}\p{Cf}]/gu, " ").replace(/\s+/gu, " ").trim();
  return cleaned.length > 0 ? cleaned.slice(0, limit) : undefined;
}

/**
 * Reads the parsed JSON of the metadata file: `{ "interface": { "display_name": …, … } }` (Codex's
 * layout) or the same keys at the top level; snake_case and camelCase are both accepted. Invalid
 * fields are dropped; an icon path that leaves the skill folder is dropped.
 */
export function parseSkillInterface(raw: unknown): SkillInterface | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const root = raw as Record<string, unknown>;
  const source =
    typeof root.interface === "object" && root.interface !== null && !Array.isArray(root.interface)
      ? (root.interface as Record<string, unknown>)
      : root;
  const pick = (...keys: string[]) => keys.map((key) => source[key]).find((value) => value !== undefined);
  const result: SkillInterface = {};
  const displayName = text(pick("display_name", "displayName"), LIMITS.displayName);
  if (displayName) result.displayName = displayName;
  const shortDescription = text(pick("short_description", "shortDescription"), LIMITS.shortDescription);
  if (shortDescription) result.shortDescription = shortDescription;
  const icon = text(pick("icon", "icon_small", "iconSmall"), LIMITS.icon);
  if (icon && !/(^|[\\/])\.\.([\\/]|$)/u.test(icon) && !icon.startsWith("/") && !/^[a-z]+:/iu.test(icon)) {
    result.icon = icon;
  } else if (icon && icon.length <= 8 && !/[\\/.]/u.test(icon)) {
    result.icon = icon;
  }
  const color = text(pick("brand_color", "brandColor"), 16);
  if (color && COLOR.test(color)) result.brandColor = color.toLowerCase();
  const defaultPrompt = text(pick("default_prompt", "defaultPrompt"), LIMITS.defaultPrompt);
  if (defaultPrompt) result.defaultPrompt = defaultPrompt;
  return Object.keys(result).length > 0 ? result : undefined;
}
