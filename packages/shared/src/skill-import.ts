// Pure rules of "Add a skill from a folder, zip or URL" (specs/skill-import.md, row 2623): which source
// forms are accepted, how a staged file list is checked and which files and lines count as commands the
// user must see before anything is written to the skills folder.

export const SKILL_IMPORT_MAX_FILES = 500;
export const SKILL_IMPORT_MAX_FILE_BYTES = 2 * 1024 * 1024;
export const SKILL_IMPORT_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const SKILL_IMPORT_MAX_COMMANDS = 200;

export type SkillImportSource =
  | { kind: "folder"; path: string }
  | { kind: "zip"; path: string }
  | { kind: "url"; url: string };

export interface SkillImportFile {
  /** Path inside the skill folder, `/`-separated. */
  path: string;
  bytes: number;
  executable: boolean;
}

export interface SkillImportCommand {
  file: string;
  /** 1-based line, 0 for a whole script file. */
  line: number;
  text: string;
  reason: "script-file" | "shebang" | "shell-fence";
}

export interface SkillImportInspection {
  inspectionId: string;
  sourceLabel: string;
  name: string;
  description: string;
  files: SkillImportFile[];
  commands: SkillImportCommand[];
  totalBytes: number;
  warnings: string[];
  /** A skill with this name already exists in the user skills folder. */
  exists: boolean;
}

const SKILL_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const SCRIPT_EXTENSIONS = /\.(?:sh|bash|zsh|command|py|rb|pl|js|mjs|cjs|ts|ps1|bat|cmd|applescript|scpt)$/iu;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})\s*(sh|bash|zsh|shell|console|terminal|fish|powershell|ps1|cmd)\b/iu;

export function isValidSkillImportName(name: string): boolean {
  return SKILL_NAME.test(name);
}

/** `/`-separated relative path, or undefined for anything absolute, empty, hidden-traversing or containing `..`. */
export function normalizeSkillImportPath(raw: string): string | undefined {
  const slashed = raw.replace(/\\/gu, "/");
  if (!slashed || slashed.startsWith("/") || /^[A-Za-z]:/u.test(slashed) || slashed.includes("\0")) return undefined;
  const parts = slashed.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.length === 0 || parts.includes("..")) return undefined;
  return parts.join("/");
}

/** The shared top-level folder of a file list when every entry sits inside one, else undefined. */
export function singleRootFolder(paths: readonly string[]): string | undefined {
  let root: string | undefined;
  for (const path of paths) {
    const parts = path.split("/");
    if (parts.length < 2) return undefined;
    if (root === undefined) root = parts[0];
    else if (root !== parts[0]) return undefined;
  }
  return root;
}

/** Name and description from a SKILL.md front matter (simple `key: value` lines). */
export function readSkillImportFrontmatter(markdown: string): { name: string; description: string } | undefined {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown);
  if (!match?.[1]) return undefined;
  const read = (key: string): string => {
    const line = new RegExp(`^${key}:[ \\t]*(.*)$`, "mu").exec(match[1] ?? "");
    return (line?.[1] ?? "").trim().replace(/^(["'])(.*)\1$/u, "$2");
  };
  const name = read("name");
  return name ? { name, description: read("description") } : undefined;
}

/** Files and lines that would run if the skill is used: script files, shebang lines and shell code blocks. */
export function findSkillImportCommands(
  files: ReadonlyArray<{ path: string; executable: boolean; text?: string }>,
): SkillImportCommand[] {
  const commands: SkillImportCommand[] = [];
  const add = (command: SkillImportCommand) => {
    if (commands.length < SKILL_IMPORT_MAX_COMMANDS) commands.push(command);
  };
  for (const file of files) {
    const lines = file.text?.split(/\r?\n/u);
    if (SCRIPT_EXTENSIONS.test(file.path) || file.executable) {
      add({ file: file.path, line: 0, text: file.path, reason: "script-file" });
    }
    if (!lines) continue;
    if (lines[0]?.startsWith("#!") && !SCRIPT_EXTENSIONS.test(file.path)) {
      add({ file: file.path, line: 1, text: lines[0].slice(0, 200), reason: "shebang" });
    }
    if (!/\.mdx?$/iu.test(file.path)) continue;
    let fence: string | undefined;
    lines.forEach((line, index) => {
      if (fence === undefined) {
        const open = FENCE_OPEN.exec(line);
        if (open?.[1]) fence = open[1];
        return;
      }
      if (line.trim().startsWith(fence[0]!.repeat(fence.length))) {
        fence = undefined;
        return;
      }
      if (line.trim()) add({ file: file.path, line: index + 1, text: line.trim().slice(0, 200), reason: "shell-fence" });
    });
  }
  return commands;
}

/** GitHub folder URL → the repository archive to download and the folder inside it. */
export function parseGithubSkillFolderUrl(
  value: string,
): { archiveUrl: string; subpath: string } | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.hostname !== "github.com") return undefined;
  const parts = url.pathname.split("/").filter(Boolean).map(decodeURIComponent);
  const [owner, repo, kind, ref, ...rest] = parts;
  if (!owner || !repo || kind !== "tree" || !ref) return undefined;
  const subpath = rest.length > 0 ? normalizeSkillImportPath(rest.join("/")) : "";
  if (subpath === undefined) return undefined;
  const safe = /^[A-Za-z0-9._-]+$/u;
  if (!safe.test(owner) || !safe.test(repo) || !/^[A-Za-z0-9._/-]+$/u.test(ref) || ref.includes("..")) return undefined;
  return { archiveUrl: `https://codeload.github.com/${owner}/${repo}/zip/${ref}`, subpath };
}

/** An https URL to a `.zip` file on a public host; loopback, private and credentialed URLs are refused. */
export function parseHttpsZipUrl(value: string): URL | undefined {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return undefined;
  }
  if (url.protocol !== "https:" || url.username || url.password) return undefined;
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) return undefined;
  if (host.startsWith("[") || /^(?:\d{1,3}\.){3}\d{1,3}$/u.test(host)) return undefined;
  if (!/\.zip$/iu.test(url.pathname)) return undefined;
  return url;
}
