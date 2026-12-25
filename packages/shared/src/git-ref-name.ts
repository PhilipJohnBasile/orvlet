/**
 * Strict check for a branch or ref name that a client, an MCP tool, a model or a repository file
 * supplies, before it reaches a Git, gh or ssh command line (specs/git-hardening.md, "Refs from
 * outside"). It follows `git check-ref-format` and also refuses a leading dash, so the value can
 * never be read as an option such as `--upload-pack=<command>`. Pure; no I/O.
 */
const MAX_REF_LENGTH = 512;

export function isSafeGitRefName(value: string): boolean {
  if (value.length === 0 || value.length > MAX_REF_LENGTH) return false;
  if (value.startsWith("-") || value.startsWith("/") || value.endsWith("/") || value.endsWith(".")) return false;
  if (value.endsWith(".lock") || value === "@") return false;
  if (value.includes("..") || value.includes("@{") || value.includes("//")) return false;
  // Control characters, space and the characters Git reserves for revision syntax.
  if (/[\u0000- \u007f~^:?*[\\]/u.test(value)) return false;
  return value.split("/").every((component) => component.length > 0 && !component.startsWith(".") && !component.endsWith(".lock"));
}

/** A remote name (`origin`, `upstream`) as Git accepts it, never an option or a URL. */
export function isSafeGitRemoteName(value: string): boolean {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/u.test(value) && !value.includes("..");
}
