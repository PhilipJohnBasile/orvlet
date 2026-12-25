// Glob matching of file-changed automation triggers (specs/automation-triggers.md). Pure.

/** Path segments never reported to a file-changed trigger. */
export const FILE_CHANGED_IGNORED_SEGMENTS: ReadonlySet<string> = new Set([
  ".git",
  "node_modules",
  ".orvlet",
  "dist",
  "build",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "target",
  "coverage",
  "__pycache__",
  ".venv",
  ".DS_Store",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

/** Converts a glob with `*`, `**` and `?` into an anchored regular expression over `/` paths. */
export function globToRegExp(glob: string): RegExp {
  const normalized = glob.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  let pattern = "";
  for (let index = 0; index < normalized.length; index += 1) {
    const char = normalized[index]!;
    if (char === "*") {
      if (normalized[index + 1] === "*") {
        const followedBySlash = normalized[index + 2] === "/";
        pattern += followedBySlash ? "(?:.*/)?" : ".*";
        index += followedBySlash ? 2 : 1;
      } else {
        pattern += "[^/]*";
      }
    } else if (char === "?") {
      pattern += "[^/]";
    } else {
      pattern += escapeRegExp(char);
    }
  }
  return new RegExp(`^${pattern}$`);
}

export function isIgnoredChangedPath(relativePath: string): boolean {
  return relativePath
    .replace(/\\/g, "/")
    .split("/")
    .some((segment) => FILE_CHANGED_IGNORED_SEGMENTS.has(segment));
}

/** True when a project-relative path should fire a file-changed trigger with this glob. */
export function matchesFileChangedTrigger(relativePath: string, glob: string): boolean {
  const normalized = relativePath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!normalized || normalized.startsWith("../") || isIgnoredChangedPath(normalized)) return false;
  return globToRegExp(glob).test(normalized);
}
