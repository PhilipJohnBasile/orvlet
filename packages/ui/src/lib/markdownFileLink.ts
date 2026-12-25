import { decodeFilePathUriEscapes, isAbsoluteFilePath, joinFilePath } from "@/lib/path.js";
import { stripBalancedAssistantPathQuotes } from "@/lib/assistantPathQuotes.js";

/** A 1-based line range parsed from a Markdown file link; clamping and validation happen on preview open. */
export interface MarkdownFileLinkLineRange {
  startLine: number;
  endLine: number;
}

export interface ParsedMarkdownFileLink {
  path: string;
  /** First range's start line, retained for single-line callers. `lineRanges` is the single source of truth. */
  lineNumber: number | null;
  columnNumber: number | null;
  /** `:42` -> [42-42]; `:30-35`, `#L30-L35` -> [30-35]; `:30,40-42` -> [30-30, 40-42]. Empty when no lines. */
  lineRanges: MarkdownFileLinkLineRange[];
}

export interface MarkdownFileLinkResolveOptions {
  /** Reports the current workspace host user's home; the renderer does not read the machine's home. */
  homePath?: string;
  /**
   * Directory of a Markdown file the user opened (preview pane only). Relative targets (`./`,
   * `../`, bare file names and subfolder paths) resolve from it instead of the workspace root,
   * including `../` above it. Conversation Markdown never passes it, so its workspace-root
   * resolution (and the file service's confinement of the result) is unchanged.
   */
  baseDirectoryPath?: string;
}

const LINE_AND_COLUMN_SUFFIX_RE = /^(?<path>.+):(?<line>\d+):(?<column>\d+)$/;
// `:42`, `:30-35`, `:30,40`, `:30-35,40-42`: match only when the entire suffix consists of digits,
// `-`, and `,`, so drive prefixes like `C:/a.ts` and ordinary filenames containing colons do not match.
const LINE_RANGES_SUFFIX_RE = /^(?<path>.+):(?<ranges>\d+(?:-\d+)?(?:,\d+(?:-\d+)?)*)$/;
// Capture start line, optional start column, and optional end line/column in `#L30`, `#L30-L35`,
// `#L30-35`, `#L10C5`, and `#L10C5-L20C12`.
const HASH_LINE_SUFFIX_RE =
  /^(?<path>.+)#L(?<line>\d+)(?:C(?<column>\d+))?(?:-L?(?<endLine>\d+)(?:C(?<endColumn>\d+))?)?$/i;
const FILE_URL_PROTOCOL_RE = /^file:\/\//i;
const HARDEN_SAFE_WINDOWS_ABSOLUTE_PATH_RE = /^\/[a-zA-Z]:\//;
const COMMON_UNIX_ABSOLUTE_ROOT_SEGMENTS = new Set([
  "Applications",
  "Library",
  "System",
  "Users",
  "Volumes",
  "bin",
  "boot",
  "dev",
  "etc",
  "home",
  "lib",
  "lib64",
  "media",
  "mnt",
  "opt",
  "private",
  "proc",
  "root",
  "run",
  "sbin",
  "srv",
  "sys",
  "tmp",
  "usr",
  "var",
]);

function isWorkspaceRelativeFileHref(href: string): boolean {
  return href.startsWith("./");
}

function normalizeHomeRelativePath(path: string): string | null {
  if (path.startsWith("./~/") || path.startsWith("./~\\")) {
    return path.slice(2);
  }
  return /^~[\\/]/.test(path) ? path : null;
}

function isHomeRelativeFilePath(path: string): boolean {
  return normalizeHomeRelativePath(path) !== null;
}

function isUnsupportedNamedHomePath(path: string): boolean {
  return /^~[^\\/]+[\\/]/.test(path);
}

function resolveHomeRelativeFilePath(path: string, homePath: string | undefined): string | null {
  const homeRelativePath = normalizeHomeRelativePath(path);
  if (!homeRelativePath || !homePath || !isAbsoluteFilePath(homePath)) {
    return null;
  }

  const separator = homePath.includes("\\") && !homePath.includes("/") ? "\\" : "/";
  return joinFilePath(homePath, homeRelativePath.slice(2).replace(/[\\/]/g, separator));
}

function isBareWorkspaceRelativeFileHref(href: string): boolean {
  if (
    !href ||
    href.startsWith("/") ||
    href.startsWith("#") ||
    href.startsWith("../") ||
    /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(href)
  ) {
    return false;
  }

  return href.includes("/") || href.includes("\\");
}

function isAbsoluteMarkdownFileHref(rawHref: string, normalizedHref: string): boolean {
  return (
    isAbsoluteFilePath(rawHref) ||
    isAbsoluteFilePath(normalizedHref) ||
    normalizedHref.startsWith("//")
  );
}

function isLikelyUnixAbsoluteFilePath(path: string): boolean {
  if (!path.startsWith("/") || path.startsWith("//")) {
    return false;
  }

  const firstSegment = path.slice(1).split("/")[0];
  return Boolean(firstSegment && COMMON_UNIX_ABSOLUTE_ROOT_SEGMENTS.has(firstSegment));
}

function isPathInsideWorkspaceRoot(path: string, workspacePath: string): boolean {
  const normalizedPath = path.replace(/\\/g, "/").replace(/\/$/, "");
  const normalizedWorkspacePath = workspacePath.replace(/\\/g, "/").replace(/\/$/, "");
  return (
    normalizedPath === normalizedWorkspacePath ||
    normalizedPath.startsWith(`${normalizedWorkspacePath}/`)
  );
}

function parseFileUrlPath(path: string): string | null {
  if (!FILE_URL_PROTOCOL_RE.test(path)) {
    return null;
  }

  try {
    const url = new URL(path);
    if (url.protocol !== "file:") {
      return null;
    }

    const decodedPathname = decodeFilePathUriEscapes(url.pathname);
    if (/^\/[a-zA-Z]:\//.test(decodedPathname)) {
      return decodedPathname.slice(1);
    }

    if (url.hostname && url.hostname !== "localhost") {
      return `//${url.hostname}${decodedPathname}`;
    }

    return decodedPathname;
  } catch {
    return null;
  }
}

function normalizeMarkdownFilePath(path: string): string {
  return parseFileUrlPath(path) ?? decodeFilePathUriEscapes(path);
}

export function normalizeWorkspaceRelativeFilePath(relativePath: string): string | null {
  const segments: string[] = [];
  for (const segment of relativePath.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      if (segments.length === 0) {
        // Just checking that the path starts with ../ is not enough: after folding, an embedded .. will escape the workspace.
        // Here the renderer runs stat/checkFilesExist before normalizing cross-platform path syntax into a single form, so the root directory was rejected directly when dropped.
        return null;
      }
      segments.pop();
      continue;
    }
    segments.push(segment);
  }

  return segments.join("/");
}

/** A relative href an opened file may resolve from its own directory (never a scheme or absolute path). */
function isBaseRelativeFileHref(path: string): boolean {
  return (
    Boolean(path) &&
    !path.startsWith("#") &&
    !path.startsWith("//") &&
    !isAbsoluteFilePath(path) &&
    !/^[a-zA-Z][a-zA-Z\d+.-]*:/.test(path)
  );
}

/**
 * Joins `relativePath` onto an absolute base directory, folding `.` and `..` (clamped at the
 * filesystem root, like path resolution). Returns null when nothing remains but the root.
 */
function resolvePathFromBaseDirectory(
  baseDirectoryPath: string,
  relativePath: string,
): string | null {
  if (!isAbsoluteFilePath(baseDirectoryPath)) return null;
  const separator =
    baseDirectoryPath.includes("\\") && !baseDirectoryPath.includes("/") ? "\\" : "/";
  const normalizedBase = baseDirectoryPath.replace(/\\/g, "/").replace(/\/+$/, "") || "/";
  let prefix: string;
  let rest: string;
  const drive = normalizedBase.match(/^[a-zA-Z]:/);
  if (drive) {
    prefix = `${drive[0]}/`;
    rest = normalizedBase.slice(2).replace(/^\/+/, "");
  } else if (normalizedBase.startsWith("//")) {
    const parts = normalizedBase.slice(2).split("/").filter(Boolean);
    prefix = `//${parts.slice(0, 2).join("/")}/`;
    rest = parts.slice(2).join("/");
  } else if (normalizedBase.startsWith("/")) {
    prefix = "/";
    rest = normalizedBase.replace(/^\/+/, "");
  } else {
    return null;
  }
  const segments = rest ? rest.split("/").filter(Boolean) : [];
  for (const segment of relativePath.replace(/\\/g, "/").split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  if (segments.length === 0) return null;
  const joined = `${prefix}${segments.join("/")}`;
  return separator === "\\" ? joined.replace(/\//g, "\\") : joined;
}

function resolveContainedWorkspaceRelativePath(
  workspacePath: string,
  relativePath: string,
): string | null {
  const normalizedRelativePath = normalizeWorkspaceRelativeFilePath(relativePath);
  if (normalizedRelativePath === null) return null;

  const separator = workspacePath.includes("\\") && !workspacePath.includes("/") ? "\\" : "/";
  return joinFilePath(workspacePath, normalizedRelativePath.replaceAll("/", separator));
}

/** Normalizes, sorts, and merges overlapping or duplicate 1-based line ranges. */
export function mergeMarkdownFileLinkLineRanges(
  ranges: readonly MarkdownFileLinkLineRange[],
): MarkdownFileLinkLineRange[] {
  const normalized = ranges
    .filter((range) => Number.isSafeInteger(range.startLine) && Number.isSafeInteger(range.endLine))
    .map((range) => ({
      startLine: Math.min(range.startLine, range.endLine),
      endLine: Math.max(range.startLine, range.endLine),
    }))
    .filter((range) => range.startLine > 0 && range.endLine > 0)
    .sort((a, b) => a.startLine - b.startLine || a.endLine - b.endLine);
  const merged: MarkdownFileLinkLineRange[] = [];
  for (const range of normalized) {
    const previous = merged[merged.length - 1];
    if (previous && range.startLine <= previous.endLine) {
      previous.endLine = Math.max(previous.endLine, range.endLine);
    } else {
      merged.push({ ...range });
    }
  }
  return merged;
}

function parseLineRangesSuffix(ranges: string): MarkdownFileLinkLineRange[] {
  return ranges.split(",").map((segment) => {
    const [start, end] = segment.split("-");
    const startLine = Number.parseInt(start!, 10);
    return { startLine, endLine: end === undefined ? startLine : Number.parseInt(end, 10) };
  });
}

function withLineRanges(
  path: string,
  lineRanges: MarkdownFileLinkLineRange[],
  columnNumber: number | null = null,
): ParsedMarkdownFileLink {
  const merged = mergeMarkdownFileLinkLineRanges(lineRanges);
  return {
    path: normalizeMarkdownFilePath(path),
    lineNumber: merged[0]?.startLine ?? null,
    columnNumber,
    lineRanges: merged,
  };
}

export function parseMarkdownFileLinkTarget(href: string): ParsedMarkdownFileLink {
  // Decode only once at the route assembly stage; decoding early at entry would turn `%2520` into `%20`,
  // which normalizeMarkdownFilePath then decodes into a space, destroying the percent-escapes in the file name.
  const normalizedHref = stripBalancedAssistantPathQuotes(href).replace(/\\/g, "/");
  const withHashLineMatch = normalizedHref.match(HASH_LINE_SUFFIX_RE);
  if (withHashLineMatch?.groups) {
    const { path, line, column, endLine } = withHashLineMatch.groups;
    if (path && line) {
      const startLine = Number.parseInt(line, 10);
      return withLineRanges(
        path,
        [{ startLine, endLine: endLine ? Number.parseInt(endLine, 10) : startLine }],
        column ? Number.parseInt(column, 10) : null,
      );
    }
  }

  const withLineAndColumnMatch = normalizedHref.match(LINE_AND_COLUMN_SUFFIX_RE);
  if (withLineAndColumnMatch?.groups) {
    const { path, line, column } = withLineAndColumnMatch.groups;
    if (path && line && column) {
      const startLine = Number.parseInt(line, 10);
      return withLineRanges(path, [{ startLine, endLine: startLine }], Number.parseInt(column, 10));
    }
  }

  const withLineRangesMatch = normalizedHref.match(LINE_RANGES_SUFFIX_RE);
  if (withLineRangesMatch?.groups) {
    const { path, ranges } = withLineRangesMatch.groups;
    if (path && ranges) {
      return withLineRanges(path, parseLineRangesSuffix(ranges));
    }
  }

  return withLineRanges(normalizedHref, []);
}

export function resolveMarkdownFileLink(
  workspacePath: string | undefined,
  href: string,
  options: MarkdownFileLinkResolveOptions = {},
): ParsedMarkdownFileLink | null {
  // Local file links in chat messages can now be either `./src/app.ts`, a workspace-relative path,
  // or `/abs/path/app.ts:30`, an absolute path plus a line number.
  // Only a leading `/` is treated as workspace-relative; otherwise the absolute path is allowed to be prefixed with the workspace path.
  // At the same time `:30` here, first strip the optional line number and then separate the "relative path" from the "absolute path".
  const parsedTarget = parseMarkdownFileLinkTarget(href);

  if (isUnsupportedNamedHomePath(parsedTarget.path)) {
    return null;
  }

  const homePath = resolveHomeRelativeFilePath(parsedTarget.path, options.homePath);
  if (isHomeRelativeFilePath(parsedTarget.path)) {
    return homePath
      ? {
          ...parsedTarget,
          path: homePath,
        }
      : null;
  }

  if (HARDEN_SAFE_WINDOWS_ABSOLUTE_PATH_RE.test(parsedTarget.path)) {
    // `/C:/...` Only in Windows Markdown Rendering through the pipeline harden The internal format.
    // previous guard Just put the tables workspace when it becomes Windows, The road tool is supported UNC.
    // Windows workspace It may be both a plate or a reverse leaf UNC; using `/` The beginning Unix The path must be rejected.
    if (!workspacePath || workspacePath.startsWith("/") || !isAbsoluteFilePath(workspacePath)) {
      return null;
    }
    return {
      ...parsedTarget,
      path: parsedTarget.path.slice(1),
    };
  }

  const baseDirectoryPath = options.baseDirectoryPath;
  if (baseDirectoryPath && isAbsoluteFilePath(baseDirectoryPath)) {
    if (isBaseRelativeFileHref(parsedTarget.path)) {
      const resolved = resolvePathFromBaseDirectory(baseDirectoryPath, parsedTarget.path);
      return resolved ? { ...parsedTarget, path: resolved } : null;
    }
    // Streamdown/rehype-harden also normalizes `./x` to `/x` (see the workspace branch below):
    // for an opened file that root-relative form names a file next to the opened file, unless it
    // is a real absolute path (a system root, inside the workspace, or an explicit file:// URL).
    if (
      parsedTarget.path.startsWith("/") &&
      !parsedTarget.path.startsWith("//") &&
      !FILE_URL_PROTOCOL_RE.test(href) &&
      !isLikelyUnixAbsoluteFilePath(parsedTarget.path) &&
      !(workspacePath && isPathInsideWorkspaceRoot(parsedTarget.path, workspacePath))
    ) {
      const resolved = resolvePathFromBaseDirectory(baseDirectoryPath, parsedTarget.path.slice(1));
      if (resolved) return { ...parsedTarget, path: resolved };
    }
  }

  if (
    isWorkspaceRelativeFileHref(parsedTarget.path) ||
    isBareWorkspaceRelativeFileHref(parsedTarget.path)
  ) {
    if (!workspacePath) {
      return null;
    }

    const relativePath = isWorkspaceRelativeFileHref(parsedTarget.path)
      ? parsedTarget.path.slice(2)
      : parsedTarget.path;
    if (!relativePath) {
      return null;
    }

    const containedPath = resolveContainedWorkspaceRelativePath(workspacePath, relativePath);
    if (!containedPath) return null;

    return {
      ...parsedTarget,
      path: containedPath,
    };
  }

  if (
    workspacePath &&
    parsedTarget.path.startsWith("/") &&
    !isLikelyUnixAbsoluteFilePath(parsedTarget.path)
  ) {
    // remote workspace commonly `/workspace`, `/repo` This type of non-systemic root directory.
    // If the link is present workspace No more, no more, no longer Markdown The rotating path is one-time.
    if (isPathInsideWorkspaceRoot(parsedTarget.path, workspacePath)) {
      return parsedTarget;
    }
    // Streamdown/rehype-harden sets `./flappy.html` normalized to `/flappy.html`.
    // The front guide here `/` stated markdown root relative link, not the system root directory; otherwise it will be wrong stat `/flappy.html`.
    const containedPath = resolveContainedWorkspaceRelativePath(
      workspacePath,
      parsedTarget.path.slice(1),
    );
    if (!containedPath) return null;
    return {
      ...parsedTarget,
      path: containedPath,
    };
  }

  if (isAbsoluteMarkdownFileHref(href, parsedTarget.path)) {
    return parsedTarget;
  }

  return null;
}
