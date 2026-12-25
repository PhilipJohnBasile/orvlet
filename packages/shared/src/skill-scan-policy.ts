// ============================================================
// Skill scan policy (pure, no I/O)
// ============================================================
//
// Shared strategy for scanning the skills directory, consumed by @orvlet/services (scanning of the table) and
// apps/orvlet-cli of @orvlet/adapters (consumed jointly by the agent),
// Avoid disputes between the two sides about `which directory should be entered`.
//
// Must be pure logic with no node:* dependency; otherwise it will break the web bundle.

/** The document name that defines a skill. */
export const SKILL_FILE_NAME = "SKILL.md";

/**
 * Subdirectory names that are skipped directly when scanning the skills directory.
 *
 * Skipping only `.` is not enough:
 * descending into the `node_modules` content directory can make a single `skills.list` take 69–256s on Windows.
 * These directories do not store user skills, so they are all excluded.
 */
export const SKILL_SCAN_EXCLUDED_DIRECTORY_NAMES: ReadonlySet<string> = new Set([
  "node_modules",
  "dist",
  "build",
  "out",
  "target",
  "vendor",
  "coverage",
  ".cache",
  ".next",
  ".turbo",
  ".venv",
  "__pycache__",
]);

/**
 * Maximum scan depth (relative to the scan root; the root itself is 0).
 *
 * Real skills live very shallowly: `root/<name>/SKILL.md`, or for grouped cases
 * `root/<group>/<name>/SKILL.md`. 8 leaves plenty of headroom, while at the same time
 * acting as a brake on super-deep directory chains formed by symlinks/junctions.
 */
export const MAX_SKILL_SCAN_DEPTH = 8;

/**
 * Skill list (including `~/.orvlet/skills`) does not descend into first-level `.` subdirectories,
 * avoiding repeated vendored copies and symlink mirrors such as `.agents`/`.cursor`;
 * at the same time it skips the `node_modules` content directory.
 */
const SKILL_DISCOVERY_DOT_DIR_ALLOWLIST = new Set([".system"]);

/** Decides whether the scan should descend into a subdirectory entry. */
export function shouldWalkSkillDirectoryEntry(entryName: string): boolean {
  if (SKILL_SCAN_EXCLUDED_DIRECTORY_NAMES.has(entryName)) {
    return false;
  }
  if (!entryName.startsWith(".")) {
    return true;
  }
  return SKILL_DISCOVERY_DOT_DIR_ALLOWLIST.has(entryName);
}
