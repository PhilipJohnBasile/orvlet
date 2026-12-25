import { homedir } from "node:os";

/** The only non-shell fields in which replacing the current home prefix preserves meaning. */
export const REVIEWER_PATH_FIELDS = new Set(["file_path", "path", "notebook_path", "cwd", "directory"]);

export function withHomeInPathFields(input: unknown, home: string = homedir()): unknown {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return input;
  const target = home.replace(/\/+$/u, "");
  const out: Record<string, unknown> = { ...(input as Record<string, unknown>) };
  for (const [key, value] of Object.entries(out)) {
    if (!REVIEWER_PATH_FIELDS.has(key) || typeof value !== "string" || !target.startsWith("/")) continue;
    if (value === target) out[key] = "~";
    else if (value.startsWith(`${target}/`)) out[key] = `~${value.slice(target.length)}`;
  }
  return out;
}
