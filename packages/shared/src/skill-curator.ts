/**
 * Skill curator (specs/skill-curator.md): local skill usage records and the pure analysis that
 * finds duplicates, overlapping skills and unused skills. No I/O and no network here; the agent
 * writes the usage file and the settings page reads it through the Host.
 */

export const SKILL_USAGE_FILE_NAME = "skill-usage.json";
export const SKILL_USAGE_MAX_ENTRIES = 2_000;
const DAY_MS = 24 * 60 * 60 * 1000;
export const SKILL_UNUSED_TRACKING_DAYS = 30;
export const SKILL_UNUSED_SINCE_LAST_USE_DAYS = 90;
export const SKILL_OVERLAP_THRESHOLD = 0.5;
const MAX_OVERLAP_PAIRS = 20;

/** Recent uses kept per skill (timestamps), to count uses in a recent window (row 1769). */
export const SKILL_RECENT_USES_KEPT = 50;
/** "Recent tasks": uses inside this many days count as recent. */
export const SKILL_RECENT_WINDOW_DAYS = 30;

export interface SkillUsageEntry {
  name: string;
  count: number;
  lastUsedAt: number;
  /** Times of the latest uses, oldest first (at most SKILL_RECENT_USES_KEPT). */
  recent?: number[];
}

export interface SkillUsageFile {
  version: 1;
  since: number;
  /** Keyed by the skill file's absolute path. */
  skills: Record<string, SkillUsageEntry>;
}

function isFiniteTime(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

/** Validates a stored usage file; bad entries are dropped, an unusable file starts over. */
export function parseSkillUsageFile(value: unknown, now: number): SkillUsageFile {
  const fresh: SkillUsageFile = { version: 1, since: now, skills: {} };
  if (!value || typeof value !== "object" || Array.isArray(value)) return fresh;
  const record = value as Record<string, unknown>;
  if (record.version !== 1 || !isFiniteTime(record.since)) return fresh;
  const skills: Record<string, SkillUsageEntry> = {};
  if (record.skills && typeof record.skills === "object" && !Array.isArray(record.skills)) {
    for (const [path, entry] of Object.entries(record.skills as Record<string, unknown>)) {
      if (!path.startsWith("/") || path.length > 4096 || !entry || typeof entry !== "object") continue;
      const { name, count, lastUsedAt } = entry as Record<string, unknown>;
      if (typeof name !== "string" || !name || name.length > 256) continue;
      if (typeof count !== "number" || !Number.isInteger(count) || count < 0) continue;
      if (!isFiniteTime(lastUsedAt)) continue;
      const recentRaw = (entry as Record<string, unknown>).recent;
      const recent = Array.isArray(recentRaw)
        ? recentRaw.filter(isFiniteTime).slice(-SKILL_RECENT_USES_KEPT)
        : undefined;
      skills[path] = { name, count, lastUsedAt, ...(recent && recent.length > 0 ? { recent } : {}) };
    }
  }
  return { version: 1, since: record.since, skills };
}

export function parseSkillUsageText(text: string | undefined, now: number): SkillUsageFile {
  if (text === undefined) return { version: 1, since: now, skills: {} };
  try {
    return parseSkillUsageFile(JSON.parse(text), now);
  } catch {
    return { version: 1, since: now, skills: {} };
  }
}

/** Records one successful load. Keeps at most SKILL_USAGE_MAX_ENTRIES, dropping the least recent. */
export function recordSkillUse(
  file: SkillUsageFile,
  use: { path: string; name: string; at: number },
): SkillUsageFile {
  const previous = file.skills[use.path];
  const recent = [...(previous?.recent ?? []), use.at].slice(-SKILL_RECENT_USES_KEPT);
  const skills = {
    ...file.skills,
    [use.path]: { name: use.name, count: (previous?.count ?? 0) + 1, lastUsedAt: use.at, recent },
  };
  const paths = Object.keys(skills);
  if (paths.length > SKILL_USAGE_MAX_ENTRIES) {
    paths
      .toSorted((left, right) => skills[left]!.lastUsedAt - skills[right]!.lastUsedAt)
      .slice(0, paths.length - SKILL_USAGE_MAX_ENTRIES)
      .forEach((path) => delete skills[path]);
  }
  return { ...file, skills };
}

/** One installed skill as the settings page lists it. */
export interface CuratorSkill {
  id: string;
  name: string;
  description: string;
  path: string;
  /** Where it is installed: project, user, plugin or inherited. */
  location: string;
  enabled: boolean;
  /** The skill's full text (SKILL.md body), to estimate what loading it costs. */
  body?: string;
}

export interface CuratorSkillUsage extends CuratorSkill {
  uses: number;
  /** Uses in the last SKILL_RECENT_WINDOW_DAYS days (recorded since the recent list existed). */
  recentUses: number;
  lastUsedAt?: number;
  /** Estimated tokens the skill's name and description add to every task while it is enabled. */
  listingTokens: number;
  /** Estimated tokens its full text adds when the agent loads it. */
  loadTokens: number;
}

/** About four characters a token: an estimate for ranking cost, not a billing figure. */
export function estimateSkillTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface SkillCuratorReport {
  since: number;
  skills: CuratorSkillUsage[];
  duplicates: Array<{ name: string; skills: CuratorSkillUsage[] }>;
  overlaps: Array<{ left: CuratorSkillUsage; right: CuratorSkillUsage; similarity: number }>;
  unused: Array<{ skill: CuratorSkillUsage; reason: "neverUsed" | "notRecently" }>;
  /** What enabled skills cost every task, and what the unused ones account for (estimates). */
  cost: { enabledListingTokens: number; unusedListingTokens: number };
}

const STOP_WORDS = new Set([
  "this", "that", "with", "when", "from", "into", "your", "they", "them", "then", "than", "have",
  "will", "what", "which", "where", "while", "about", "after", "before", "also", "only", "just",
  "each", "such", "use", "uses", "used", "using", "skill", "skills", "should", "would", "could",
  "their", "there", "these", "those", "does", "make", "makes", "help", "helps", "user", "users",
]);

function wordSet(text: string): Set<string> {
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{4,}/gu) ?? [];
  return new Set(words.filter((word) => !STOP_WORDS.has(word)));
}

export function descriptionSimilarity(left: string, right: string): number {
  const a = wordSet(left);
  const b = wordSet(right);
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

function namesOverlap(left: string, right: string): boolean {
  const a = left.toLowerCase();
  const b = right.toLowerCase();
  if (a === b || a.length < 4 || b.length < 4) return false;
  return a.includes(b) || b.includes(a);
}

export function analyzeSkills(
  skills: readonly CuratorSkill[],
  usage: SkillUsageFile,
  now: number,
): SkillCuratorReport {
  const withUsage: CuratorSkillUsage[] = skills.map((skill) => {
    const entry = usage.skills[skill.path];
    const windowStart = now - SKILL_RECENT_WINDOW_DAYS * DAY_MS;
    const { body, ...rest } = skill;
    return {
      ...rest,
      uses: entry?.count ?? 0,
      recentUses: (entry?.recent ?? []).filter((at) => at >= windowStart).length,
      listingTokens: estimateSkillTokens(`${skill.name}: ${skill.description}`),
      loadTokens: estimateSkillTokens(body ?? ""),
      ...(entry ? { lastUsedAt: entry.lastUsedAt } : {}),
    };
  });

  const byName = new Map<string, CuratorSkillUsage[]>();
  for (const skill of withUsage) {
    const key = skill.name.toLowerCase();
    byName.set(key, [...(byName.get(key) ?? []), skill]);
  }
  const duplicates = [...byName.values()]
    .filter((group) => group.length > 1 && new Set(group.map((skill) => skill.path)).size > 1)
    .map((group) => ({ name: group[0]!.name, skills: group }));

  const enabled = withUsage.filter((skill) => skill.enabled);
  const overlaps: SkillCuratorReport["overlaps"] = [];
  for (let i = 0; i < enabled.length; i += 1) {
    for (let j = i + 1; j < enabled.length; j += 1) {
      const left = enabled[i]!;
      const right = enabled[j]!;
      if (left.name.toLowerCase() === right.name.toLowerCase()) continue;
      const similarity = namesOverlap(left.name, right.name)
        ? Math.max(0.5, descriptionSimilarity(left.description, right.description))
        : descriptionSimilarity(left.description, right.description);
      if (similarity >= SKILL_OVERLAP_THRESHOLD) overlaps.push({ left, right, similarity });
    }
  }
  overlaps.sort((a, b) => b.similarity - a.similarity);

  const trackedLongEnough = now - usage.since >= SKILL_UNUSED_TRACKING_DAYS * DAY_MS;
  const unused: SkillCuratorReport["unused"] = [];
  for (const skill of enabled) {
    if (skill.lastUsedAt === undefined) {
      if (trackedLongEnough) unused.push({ skill, reason: "neverUsed" });
    } else if (now - skill.lastUsedAt > SKILL_UNUSED_SINCE_LAST_USE_DAYS * DAY_MS) {
      unused.push({ skill, reason: "notRecently" });
    }
  }

  return {
    since: usage.since,
    skills: withUsage,
    duplicates,
    overlaps: overlaps.slice(0, MAX_OVERLAP_PAIRS),
    unused,
    cost: {
      enabledListingTokens: enabled.reduce((sum, skill) => sum + skill.listingTokens, 0),
      unusedListingTokens: unused.reduce((sum, { skill }) => sum + skill.listingTokens, 0),
    },
  };
}
