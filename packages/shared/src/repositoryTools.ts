/**
 * Clone and repository discovery contracts (specs/repository-clone-and-discovery.md) and the image
 * diff contract (specs/review-and-diff.md, "Image diff"). The validation and parsing helpers are
 * pure so the Host and the renderer apply the same rules and tests can cover them without Git.
 */

export type CloneUrlKind = "https" | "ssh" | "scp";

export type CloneUrlValidation =
  | { ok: true; kind: CloneUrlKind; url: string; host: string; repositoryName: string }
  | { ok: false; reason: string };

const MAX_CLONE_URL_LENGTH = 2048;
/** Whitespace, C0/C1 control characters, DEL and the backslash are never part of a clone URL we accept. */
export function hasForbiddenUrlCharacter(value: string): boolean {
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f) || char === "\\" || /\s/u.test(char)) return true;
  }
  return false;
}
const TRANSPORT_PREFIX = /^[A-Za-z][A-Za-z0-9+.-]*::/;
const SCHEME_PREFIX = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
// scp-like syntax: [user@]host:path, where the host has no slash and the path does not start with "/"-less "//".
const SCP_LIKE = /^(?:([^@/:]+)@)?([^@/:]+):(.+)$/;
const HOST_PATTERN = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?)$/;

/** The folder name a clone gets by default: the last path segment without `.git`, sanitized. */
export function deriveCloneFolderName(pathPart: string): string | null {
  const segments = pathPart.split("/").filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1];
  if (!last) return null;
  let decoded = last;
  try {
    decoded = decodeURIComponent(last);
  } catch {
    decoded = last;
  }
  const withoutSuffix = decoded.replace(/\.git$/i, "");
  const sanitized = withoutSuffix.replace(/[^A-Za-z0-9._-]/g, "-");
  if (!sanitized || sanitized === "." || sanitized === ".." || sanitized.startsWith("-")) {
    return null;
  }
  return sanitized;
}

function refuse(reason: string): CloneUrlValidation {
  return { ok: false, reason };
}

/**
 * Accepts `https://host/path`, `ssh://[user@]host[:port]/path` and scp-like `user@host:path`.
 * Everything else (other schemes, `<transport>::` forms, local paths, option-looking values,
 * credentials in the URL) is refused with an English reason.
 */
export function validateCloneUrl(input: string): CloneUrlValidation {
  const url = input.trim();
  if (!url) return refuse("Enter a repository URL.");
  if (url.length > MAX_CLONE_URL_LENGTH) return refuse("The URL is too long.");
  if (url.startsWith("-")) {
    return refuse("A repository URL cannot start with “-”.");
  }
  if (hasForbiddenUrlCharacter(url)) {
    return refuse("The URL contains spaces, control characters or a backslash.");
  }
  if (TRANSPORT_PREFIX.test(url)) {
    return refuse("Git transport helpers such as ext:: and fd:: are not allowed. Use https or ssh.");
  }

  const schemeMatch = SCHEME_PREFIX.exec(url);
  if (schemeMatch) {
    const scheme = schemeMatch[1]!.toLowerCase();
    if (scheme !== "https" && scheme !== "ssh") {
      return refuse(`The ${scheme}: scheme is not allowed. Use https or ssh.`);
    }
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return refuse("The URL is not valid.");
    }
    if (parsed.password) {
      return refuse("Remove the password from the URL; Git's credential helper supplies it.");
    }
    if (scheme === "https" && parsed.username) {
      return refuse("Remove the user name or token from the URL; Git's credential helper supplies it.");
    }
    if (parsed.username) {
      let decodedUser = parsed.username;
      try {
        decodedUser = decodeURIComponent(parsed.username);
      } catch {
        return refuse("The user name is not valid.");
      }
      // `ssh://-oProxyCommand=…@host/…` must never reach ssh as an option, whatever Git version runs.
      if (decodedUser.startsWith("-") || hasForbiddenUrlCharacter(decodedUser)) {
        return refuse("The user name is not valid.");
      }
    }
    const host = parsed.hostname;
    if (!host || host.startsWith("-") || !HOST_PATTERN.test(host)) {
      return refuse("The URL has no valid host.");
    }
    const repositoryName = deriveCloneFolderName(parsed.pathname);
    if (!repositoryName) return refuse("The URL does not name a repository.");
    return { ok: true, kind: scheme === "https" ? "https" : "ssh", url, host, repositoryName };
  }

  if (url.includes("://")) return refuse("The URL is not valid.");
  const scpMatch = SCP_LIKE.exec(url);
  if (!scpMatch) {
    return refuse("Use an https URL, an ssh:// URL or user@host:path.");
  }
  const [, user, host, pathPart] = scpMatch as unknown as [string, string | undefined, string, string];
  if (!user) {
    // `host:path` without a user is also how Git spells some local paths (and `C:foo`); require the user.
    return refuse("Use user@host:path (for example git@github.com:org/repo.git), an https URL or an ssh:// URL.");
  }
  if (user.startsWith("-") || user.includes(":")) return refuse("The user name is not valid.");
  if (host.startsWith("-") || !HOST_PATTERN.test(host)) return refuse("The URL has no valid host.");
  if (pathPart.startsWith("-")) return refuse("The repository path cannot start with “-”.");
  const repositoryName = deriveCloneFolderName(pathPart);
  if (!repositoryName) return refuse("The URL does not name a repository.");
  return { ok: true, kind: "scp", url, host, repositoryName };
}

export type ClonePhase =
  | "starting"
  | "counting"
  | "compressing"
  | "receiving"
  | "resolving"
  | "checking-out"
  | "done";

export interface CloneProgress {
  phase: ClonePhase;
  /** 0–100 within the phase, when Git reported one. */
  percent: number | null;
}

const PROGRESS_PHASES: ReadonlyArray<[RegExp, ClonePhase]> = [
  [/Counting objects:/i, "counting"],
  [/Enumerating objects:/i, "counting"],
  [/Compressing objects:/i, "compressing"],
  [/Receiving objects:/i, "receiving"],
  [/Resolving deltas:/i, "resolving"],
  [/Updating files:/i, "checking-out"],
  [/Checking out files:/i, "checking-out"],
];

/** Parses one `git clone --progress` stderr fragment (lines end with \r or \n); null when it is not progress. */
export function parseCloneProgressLine(line: string): CloneProgress | null {
  const text = line.replace(/^remote:\s*/i, "").trim();
  for (const [pattern, phase] of PROGRESS_PHASES) {
    if (!pattern.test(text)) continue;
    const percentMatch = /(\d{1,3})%/.exec(text);
    const percent = percentMatch ? Math.min(100, Number(percentMatch[1])) : null;
    return { phase, percent };
  }
  return null;
}

/** Removes `user:password@` from any URL in a line of Git output before it is kept or shown. */
export function redactCloneOutputLine(line: string): string {
  return line.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1***@");
}

export type CloneState = "running" | "succeeded" | "failed" | "cancelled";

export interface CloneRepositoryRequest {
  url: string;
  /**
   * Absolute path of the folder to create (when `layout` is `"flat"` or omitted),
   * or the existing clone root directory under which `<host>/<owner>/<repo>` is created (when `layout` is `"ghq"`).
   */
  destination: string;
  /** Optional clone directory layout (`"flat"` default, or `"ghq"` for `<root>/<host>/<owner>/<repo>`). */
  layout?: "flat" | "ghq";
  /** Row 3037: after an SSH refusal (key or host rejected), clone once over HTTPS instead; visible in the status. */
  allowHttpsFallback?: boolean;
}

export type CloneRepositoryStart =
  | { ok: true; cloneId: string; destination: string }
  | { ok: false; reason: string };

export interface CloneStatus {
  cloneId: string;
  state: CloneState;
  phase: ClonePhase;
  percent: number | null;
  destination: string;
  error?: string;
  /** True when the SSH attempt was refused and the clone continued over HTTPS (row 3037). */
  fellBackToHttps?: boolean;
}

export interface RepositorySearchRequest {
  roots: string[];
  /** 1–6, default 3. */
  maxDepth?: number;
}

export interface DiscoveredRepository {
  path: string;
  name: string;
  branch: string | null;
  isDetached: boolean;
  lastCommit: { shortHash: string; subject: string; timeMs: number } | null;
}

export interface RepositorySearchResult {
  repositories: DiscoveredRepository[];
  /** Roots that did not exist or could not be read. */
  skippedRoots: string[];
  /** True when the folder or result cap ended the scan early. */
  truncated: boolean;
  visitedFolders: number;
}

export const REPOSITORY_SEARCH_DEFAULT_DEPTH = 3;
export const REPOSITORY_SEARCH_MAX_DEPTH = 6;

export function clampRepositorySearchDepth(value: number | undefined): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return REPOSITORY_SEARCH_DEFAULT_DEPTH;
  return Math.min(REPOSITORY_SEARCH_MAX_DEPTH, Math.max(1, Math.floor(value)));
}

export type GitImageDiffSide =
  | { kind: "image"; mimeType: string; base64: string; byteLength: number }
  | { kind: "too-large"; byteLength: number }
  | { kind: "not-image"; byteLength: number };

export interface GitImageDiffResult {
  path: string;
  before: GitImageDiffSide | null;
  after: GitImageDiffSide | null;
  error?: string;
}

const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "svg"]);

/** Whether the Review pane shows a path as an image diff (by extension; the Host checks the bytes). */
export function isImageDiffPath(path: string): boolean {
  const match = /\.([A-Za-z0-9]+)$/.exec(path);
  return Boolean(match && IMAGE_EXTENSIONS.has(match[1]!.toLowerCase()));
}

/** Image type from the leading bytes (PNG, JPEG, GIF, WebP) or SVG text for `.svg` paths. */
export function detectImageMimeType(bytes: Uint8Array, path: string): string | null {
  const startsWith = (signature: number[], offset = 0) =>
    bytes.length >= offset + signature.length &&
    signature.every((value, index) => bytes[offset + index] === value);
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "image/png";
  if (startsWith([0xff, 0xd8, 0xff])) return "image/jpeg";
  if (startsWith([0x47, 0x49, 0x46, 0x38])) return "image/gif";
  if (startsWith([0x52, 0x49, 0x46, 0x46]) && startsWith([0x57, 0x45, 0x42, 0x50], 8)) return "image/webp";
  if (/\.svg$/i.test(path)) {
    const head = new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, 4096));
    if (/<svg[\s>]/i.test(head)) return "image/svg+xml";
  }
  return null;
}

/** The HTTPS form of an SSH clone URL (`git@host:o/r.git`, `ssh://[user@]host[:port]/o/r.git`), or null. */
export function sshCloneUrlToHttps(url: string): string | null {
  const scp = /^[^@/\s:]+@([^/:\s]+):(?!\/\/)(.+)$/u.exec(url);
  if (scp) return `https://${scp[1]}/${scp[2]!.replace(/^\/+/u, "")}`;
  const ssh = /^ssh:\/\/(?:[^@/\s]+@)?([^/:\s]+)(?::\d+)?\/(.+)$/u.exec(url);
  return ssh ? `https://${ssh[1]}/${ssh[2]}` : null;
}

/** Git/ssh output that means the server refused our key or host, not a network or path failure. */
export function isSshRefusal(stderr: string): boolean {
  return /permission denied \(|host key verification failed|no matching host key|authentication failed|too many authentication failures/iu.test(stderr);
}
