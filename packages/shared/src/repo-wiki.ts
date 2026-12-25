/**
 * Repository Wiki (specs/repo-wiki.md, ledger row 1619): a cited architecture guide from static
 * analysis only. Pure — callers supply file records; no model is called. Secret-named, symlinked,
 * VCS/dependency/build-output, and gitignored files are excluded before any page is built, one
 * page's failure never discards the pages that finished, and `planRepoWikiRefresh` emits the
 * minimal change-only rebuild set.
 */

import { buildRepoWikiArchitecturePage, REPO_WIKI_ARCHITECTURE_PAGE_ID } from "./repo-wiki-architecture.js";

export { REPO_WIKI_ARCHITECTURE_PAGE_ID } from "./repo-wiki-architecture.js";
export const REPO_WIKI_MAX_FILES = 4_000;
export const REPO_WIKI_FILE_MAX_CHARS = 512 * 1024;
export const REPO_WIKI_MAX_CITATIONS_PER_PAGE = 200;

export interface RepoWikiFile {
  /** Repo-relative POSIX path. */
  path: string;
  text: string;
  symlink?: boolean;
  /** Caller walk already matched this path against gitignore rules. */
  ignored?: boolean;
}

export interface BuildRepoWikiCatalogOptions {
  /** Gitignore-style patterns (repo-root relative); last matching pattern wins, `!` negates. */
  gitignorePatterns?: readonly string[];
  /** Repo-relative paths the caller walk already determined are gitignored. */
  ignoredPaths?: ReadonlySet<string> | readonly string[];
}

export interface RepoWikiCitation {
  path: string;
  /** 1-based line of the definition, for jump-to-line. */
  line: number;
  symbol: string;
}

export interface RepoWikiCatalogGroup {
  id: string;
  title: string;
  files: string[];
  languages: Record<string, number>;
}

export interface RepoWikiCatalog {
  groups: RepoWikiCatalogGroup[];
  excluded: { path: string; reason: string }[];
  totalFiles: number;
}

/** Model-written prose for one page (specs/repo-wiki.md, "Model-written prose"). */
export interface RepoWikiPageProse {
  body: string;
  /** `providerId/modelId` of the model that wrote the prose. */
  model: string;
  generatedAt: number;
  /** Output language id (`en`, `es`, ...); absent on prose stored before the language choice (English). */
  language?: string;
  /** The grounding check's counts (specs/repo-wiki.md, "Grounding check"); absent on older prose. */
  grounding?: import("./repo-wiki-grounding.js").RepoWikiProseGrounding;
}

export interface RepoWikiPage {
  id: string;
  title: string;
  status: "done" | "failed";
  /** The factual listing (files, definitions, citations); always present on a done page. */
  body: string;
  citations: RepoWikiCitation[];
  /** Mermaid source as data; absent when the group cannot form one (see warnings). */
  diagram?: string;
  warnings: string[];
  error?: string;
  /** Model-written prose above the listing; absent when no local model wrote this page. */
  prose?: RepoWikiPageProse;
}

export interface RepoWiki {
  catalog: RepoWikiCatalog;
  pages: RepoWikiPage[];
  /** True exactly when no page carries model-written prose. */
  staticOnly: boolean;
}

const SECRET_NAME =
  /(^|\/)\.env(\.|$)|secret|credential|password|passwd|api[-_]?key|id_rsa|id_ed25519|\.pem$|\.key$/iu;

function pathSegments(path: string): string[] {
  return path.split("/").filter((segment) => segment !== "" && segment !== ".");
}

/**
 * Walk-level refusal: VCS internals, dependency directories, and build outputs never belong
 * in the catalog, whatever the caller's walk supplied. Matched per path segment at any depth.
 */
export function repoWikiWalkExclusionReason(path: string): string | undefined {
  for (const segment of pathSegments(path)) {
    if (segment === ".git") return ".git directory excluded";
    if (segment === "node_modules") return "dependency directory excluded";
    if (segment === "dist" || segment === "build" || segment === "out" || segment === "target")
      return "build output directory excluded";
  }
  return undefined;
}

function segmentGlobRegex(glob: string): RegExp {
  const source = [...glob]
    .map((char) => {
      if (char === "*") return "[^/]*";
      if (char === "?") return "[^/]";
      return char.replace(/[.+^${}()|[\]\\]/u, "\\$&");
    })
    .join("");
  return new RegExp(`^${source}$`, "u");
}

/** Segment-wise glob match; a `**` pattern segment matches zero or more path segments. */
function matchPathSegments(
  patternSegments: readonly string[],
  segments: readonly string[],
): boolean {
  if (patternSegments.length === 0) return segments.length === 0;
  const [head, ...rest] = patternSegments as [string, ...string[]];
  if (head === "**") {
    for (let skip = 0; skip <= segments.length; skip += 1)
      if (matchPathSegments(rest, segments.slice(skip))) return true;
    return false;
  }
  if (segments.length === 0) return false;
  return (
    segmentGlobRegex(head).test(segments[0]!) && matchPathSegments(rest, segments.slice(1))
  );
}

function gitignorePatternMatches(pattern: string, segments: readonly string[]): boolean {
  const directoryOnly = pattern.endsWith("/");
  const body = directoryOnly ? pattern.slice(0, -1) : pattern;
  const anchored = body.includes("/");
  const patternSegments = pathSegments(body);
  if (patternSegments.length === 0) return false;
  // A pattern that matches an ancestor directory ignores everything under it; a
  // directory-only pattern never matches the file segment itself.
  const lastPrefix = directoryOnly ? segments.length - 1 : segments.length;
  for (let length = 1; length <= lastPrefix; length += 1) {
    const prefix = segments.slice(0, length);
    const matched = anchored
      ? matchPathSegments(patternSegments, prefix)
      : segmentGlobRegex(patternSegments[patternSegments.length - 1]!).test(prefix[length - 1]!);
    if (matched) return true;
  }
  return false;
}

/**
 * Pure gitignore-subset matcher (see specs/repo-wiki.md): comments and blank lines are
 * skipped, `!` negates, and the last matching pattern wins.
 */
export function isRepoWikiGitignored(path: string, patterns: readonly string[]): boolean {
  const segments = pathSegments(path);
  let ignored = false;
  for (const raw of patterns) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const negated = line.startsWith("!");
    if (gitignorePatternMatches(negated ? line.slice(1) : line, segments)) ignored = !negated;
  }
  return ignored;
}

export function repoWikiExclusionReason(
  file: RepoWikiFile,
  options: BuildRepoWikiCatalogOptions = {},
): string | undefined {
  if (file.symlink) return "symlinked file excluded";
  if (SECRET_NAME.test(file.path)) return "secret-named file excluded";
  const walkReason = repoWikiWalkExclusionReason(file.path);
  if (walkReason) return walkReason;
  if (file.text.includes("\0")) return "binary file excluded";
  if (file.text.length > REPO_WIKI_FILE_MAX_CHARS) return "file over the 512 KiB wiki limit";
  if (file.ignored) return "gitignored path excluded";
  const ignoredPaths = options.ignoredPaths;
  if (
    ignoredPaths &&
    ("has" in ignoredPaths ? ignoredPaths.has(file.path) : ignoredPaths.includes(file.path))
  )
    return "gitignored path excluded";
  if (options.gitignorePatterns && isRepoWikiGitignored(file.path, options.gitignorePatterns))
    return "gitignored path excluded";
  return undefined;
}

function languageOf(path: string): string {
  const extension = path.split(".").pop()?.toLowerCase() ?? "";
  return (
    {
      ts: "TypeScript",
      tsx: "TypeScript",
      js: "JavaScript",
      jsx: "JavaScript",
      py: "Python",
      rs: "Rust",
      go: "Go",
      md: "Markdown",
      json: "JSON",
    }[extension] ??
    (extension || "other")
  );
}

/** Page/group id owning a path: its first segment, or "(root)" at the top level. */
export function repoWikiGroupIdOf(path: string): string {
  const slash = path.indexOf("/");
  return slash === -1 ? "(root)" : path.slice(0, slash);
}
const groupIdOf = repoWikiGroupIdOf;

/** Catalog first: structure without page bodies, so a reader can browse before generating. */
export function buildRepoWikiCatalog(
  files: readonly RepoWikiFile[],
  options: BuildRepoWikiCatalogOptions = {},
): RepoWikiCatalog {
  if (files.length > REPO_WIKI_MAX_FILES)
    throw new Error(`At most ${REPO_WIKI_MAX_FILES} files can be catalogued at once.`);
  const normalized: BuildRepoWikiCatalogOptions = {
    ...options,
    ...(options.ignoredPaths ? { ignoredPaths: new Set(options.ignoredPaths) } : {}),
  };
  const excluded: RepoWikiCatalog["excluded"] = [];
  const groups = new Map<string, RepoWikiCatalogGroup>();
  let totalFiles = 0;
  for (const file of files) {
    const reason = repoWikiExclusionReason(file, normalized);
    if (reason) {
      excluded.push({ path: file.path, reason });
      continue;
    }
    totalFiles += 1;
    const id = groupIdOf(file.path);
    const group = groups.get(id) ?? {
      id,
      title: id === "(root)" ? "Repository root" : id,
      files: [],
      languages: {},
    };
    group.files.push(file.path);
    const language = languageOf(file.path);
    group.languages[language] = (group.languages[language] ?? 0) + 1;
    groups.set(id, group);
  }
  return {
    groups: [...groups.values()].sort((a, b) => a.id.localeCompare(b.id)),
    excluded,
    totalFiles,
  };
}

const DEFINITION =
  /^\s*(?:export\s+(?:default\s+)?(?:async\s+)?(function|class|interface|type|enum|const|let|var)\s+([A-Za-z_$][\w$]*))|^\s*(def|class)\s+([A-Za-z_]\w*)/u;

export function repoWikiCitations(file: RepoWikiFile): RepoWikiCitation[] {
  const citations: RepoWikiCitation[] = [];
  const lines = file.text.split("\n");
  for (const [index, line] of lines.entries()) {
    const match = DEFINITION.exec(line);
    const symbol = match?.[2] ?? match?.[4];
    if (symbol) citations.push({ path: file.path, line: index + 1, symbol });
  }
  return citations;
}

function diagramFor(group: RepoWikiCatalogGroup): { diagram?: string; warning?: string } {
  const nodeId = group.id.replace(/[^\w]/gu, "_");
  if (!/^[A-Za-z_]/u.test(nodeId))
    return { warning: `No diagram for "${group.id}": its name cannot form a diagram node.` };
  const children = [
    ...new Set(group.files.map((path) => path.split("/")[1]).filter(Boolean)),
  ].slice(0, 12);
  const edges = children.map(
    (child, index) => `  ${nodeId} --> ${nodeId}_${index}["${String(child).replace(/"/gu, "")}"]`,
  );
  return {
    diagram: ["graph TD", `  ${nodeId}["${group.title.replace(/"/gu, "")}"]`, ...edges].join("\n"),
  };
}

export interface GenerateRepoWikiOptions extends BuildRepoWikiCatalogOptions {
  /**
   * Optional per-page summary hook for a later model-backed slice. This slice ships none:
   * when absent, bodies are static listings. A throwing hook fails only its own page.
   */
  summarize?: (page: { group: RepoWikiCatalogGroup; citations: RepoWikiCitation[] }) => string;
}

export function generateRepoWiki(
  files: readonly RepoWikiFile[],
  options: GenerateRepoWikiOptions = {},
): RepoWiki {
  const catalog = buildRepoWikiCatalog(files, options);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const pages: RepoWikiPage[] = [
    {
      id: "index",
      title: "Architecture guide",
      status: "done",
      body: [
        "# Architecture guide",
        "",
        "Generated by static analysis; group pages list their files and definitions, and may carry model-written prose above that listing when a local model was available.",
        "",
        "- Architecture overview: execution paths, process boundaries, data and state flow, configuration, extension points and risk areas, each entry cited",
        ...catalog.groups.map((group) => `- ${group.title}: ${group.files.length} files`),
        ...(catalog.excluded.length
          ? [
              "",
              `Excluded ${catalog.excluded.length} file(s) (secret-named, symlinked, binary, oversize, VCS/dependency/build-output or gitignored); their contents were not read into any page.`,
            ]
          : []),
      ].join("\n"),
      citations: [],
      warnings: [],
    },
  ];
  // The architecture overview (row 1619): guide topics from a line scan, each entry cited. Its
  // failure fails only this page, like a group page.
  try {
    pages.push(buildRepoWikiArchitecturePage(catalog.groups.flatMap((group) => group.files).map((path) => byPath.get(path)!)));
  } catch (error) {
    pages.push({
      id: REPO_WIKI_ARCHITECTURE_PAGE_ID,
      title: "Architecture overview",
      status: "failed",
      body: "",
      citations: [],
      warnings: [],
      error: error instanceof Error ? error.message : "Page generation failed.",
    });
  }
  for (const group of catalog.groups) {
    const warnings: string[] = [];
    try {
      const citations = group.files
        .flatMap((path) => repoWikiCitations(byPath.get(path)!))
        .slice(0, REPO_WIKI_MAX_CITATIONS_PER_PAGE);
      const { diagram, warning } = diagramFor(group);
      if (warning) warnings.push(warning);
      const summary = options.summarize?.({ group, citations });
      const body = [
        `# ${group.title}`,
        "",
        ...(summary ? [summary, ""] : []),
        `Files (${group.files.length}):`,
        ...group.files.map((path) => `- \`${path}\``),
        "",
        "Exported definitions:",
        ...(citations.length
          ? citations.map(
              (citation) => `- \`${citation.symbol}\` — \`${citation.path}:${citation.line}\``,
            )
          : ["- None found by the static scan."]),
      ].join("\n");
      pages.push({
        id: group.id,
        title: group.title,
        status: "done",
        body,
        citations,
        warnings,
        ...(diagram ? { diagram } : {}),
      });
    } catch (error) {
      pages.push({
        id: group.id,
        title: group.title,
        status: "failed",
        body: "",
        citations: [],
        warnings,
        error: error instanceof Error ? error.message : "Page generation failed.",
      });
    }
  }
  return { catalog, pages, staticOnly: true };
}

// ---- Change-only refresh planning (pure; executing the rebuild is the caller's job) ----

/** FNV-1a 64-bit content fingerprint. Change detection only — not a security hash. */
export function repoWikiContentHash(text: string): string {
  let hash = 0xcbf29ce484222325n;
  const prime = 0x100000001b3n;
  const mask = 0xffffffffffffffffn;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    hash = ((hash ^ BigInt(code & 0xff)) * prime) & mask;
    hash = ((hash ^ BigInt((code >> 8) & 0xff)) * prime) & mask;
  }
  return hash.toString(16).padStart(16, "0");
}

/** Content hashes for the files the catalog includes, keyed by path in sorted order. */
export function repoWikiFileHashes(
  files: readonly RepoWikiFile[],
  options: BuildRepoWikiCatalogOptions = {},
): Record<string, string> {
  const catalog = buildRepoWikiCatalog(files, options);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const hashes: Record<string, string> = {};
  for (const path of catalog.groups.flatMap((group) => group.files).sort())
    hashes[path] = repoWikiContentHash(byPath.get(path)!.text);
  return hashes;
}

export interface RepoWikiRefreshPlan {
  added: string[];
  changed: string[];
  removed: string[];
  unchanged: string[];
  /** Minimal sorted set of page ids to rebuild; empty when nothing changed. */
  rebuildPageIds: string[];
  nextCatalog: RepoWikiCatalog;
  nextHashes: Record<string, string>;
}

/**
 * Minimal rebuild set between the previous catalog hashes and a new file set. A content-only
 * change rebuilds exactly its group page; added/removed files also rebuild the index, whose
 * body lists group file counts. Excluded files never appear in the plan.
 */
export function planRepoWikiRefresh(
  previousHashes: Readonly<Record<string, string>>,
  files: readonly RepoWikiFile[],
  options: BuildRepoWikiCatalogOptions = {},
): RepoWikiRefreshPlan {
  const nextCatalog = buildRepoWikiCatalog(files, options);
  const byPath = new Map(files.map((file) => [file.path, file]));
  const nextHashes: Record<string, string> = {};
  for (const path of nextCatalog.groups.flatMap((group) => group.files).sort())
    nextHashes[path] = repoWikiContentHash(byPath.get(path)!.text);

  const added: string[] = [];
  const changed: string[] = [];
  const unchanged: string[] = [];
  for (const path of Object.keys(nextHashes)) {
    if (!(path in previousHashes)) added.push(path);
    else if (previousHashes[path] !== nextHashes[path]) changed.push(path);
    else unchanged.push(path);
  }
  const removed = Object.keys(previousHashes)
    .filter((path) => !(path in nextHashes))
    .sort();

  const rebuild = new Set(
    [...added, ...changed, ...removed].map((path) => groupIdOf(path)),
  );
  if (added.length > 0 || removed.length > 0) rebuild.add("index");
  // The overview scans every included file, so any change rebuilds it.
  if (rebuild.size > 0) rebuild.add(REPO_WIKI_ARCHITECTURE_PAGE_ID);
  return {
    added,
    changed,
    removed,
    unchanged,
    rebuildPageIds: [...rebuild].sort((a, b) => a.localeCompare(b)),
    nextCatalog,
    nextHashes,
  };
}
// Job state machine and runner views live in ./repo-wiki-job.ts (file-size governance).
export {
  repoWikiJobReducer,
  type RepoWikiJobAction,
  type RepoWikiJobState,
  type RepoWikiDocumentView,
  type RepoWikiProseRunSummary,
  type RepoWikiRunSummary,
  type RepoWikiStatusView,
  type RepoWikiWorkspaceRef,
} from "./repo-wiki-job.js";
