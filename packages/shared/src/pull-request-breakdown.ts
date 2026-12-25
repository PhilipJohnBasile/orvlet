// Pull request change breakdown (specs/pull-request-breakdown.md, ledger row 3211): sorts a pull request's
// changed files into code, tests, generated and mechanical changes so a reviewer sees where the real change is.
// Pure: it reads only paths, status words and the unified patch GitHub returned.
export const CHANGE_KINDS = ["code", "tests", "generated", "mechanical"] as const;
export type ChangeKind = (typeof CHANGE_KINDS)[number];

export interface BreakdownFile {
  path: string;
  /** GitHub's file status word: added, modified, removed, renamed, copied, changed. */
  status: string;
  /** The unified patch, or null when GitHub did not return one (binary or too large). */
  patch: string | null;
}

export interface BreakdownBucket {
  files: number;
  additions: number;
  deletions: number;
}
export type ChangeBreakdown = Record<ChangeKind, BreakdownBucket> & { total: BreakdownBucket };

const GENERATED_NAMES = new Set([
  "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "npm-shrinkwrap.json", "bun.lockb", "bun.lock", "cargo.lock", "gemfile.lock",
  "poetry.lock", "composer.lock", "go.sum", "packages.lock.json", "podfile.lock", "package.resolved", "flake.lock",
]);
const GENERATED_SEGMENTS = new Set(["dist", "build", "generated", "__generated__", "vendor", "node_modules", ".next", "coverage"]);
const TEST_SEGMENTS = new Set(["test", "tests", "__tests__", "spec", "specs", "__mocks__", "fixtures", "e2e"]);
const GENERATED_MARKER = /@generated|\bDO NOT EDIT\b|\bAUTO-?GENERATED\b|\bcode generated\b/iu;

export function patchCounts(patch: string | null): { additions: number; deletions: number } {
  if (!patch) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+") && !line.startsWith("+++")) additions += 1;
    else if (line.startsWith("-") && !line.startsWith("---")) deletions += 1;
  }
  return { additions, deletions };
}

const isTestPath = (path: string): boolean => {
  const segments = path.toLowerCase().split("/");
  const name = segments.at(-1) ?? "";
  return (
    segments.slice(0, -1).some((segment) => TEST_SEGMENTS.has(segment)) ||
    /\.(test|spec)\.[a-z0-9]+$/u.test(name) ||
    /_test\.[a-z0-9]+$/u.test(name) ||
    /^test_.+\.py$/u.test(name) ||
    /tests?\.(swift|kt|java|cs)$/u.test(name)
  );
};

const isGeneratedPath = (path: string, patch: string | null): boolean => {
  const lower = path.toLowerCase();
  const name = lower.split("/").at(-1) ?? "";
  if (GENERATED_NAMES.has(name)) return true;
  if (lower.split("/").slice(0, -1).some((segment) => GENERATED_SEGMENTS.has(segment))) return true;
  if (/\.(min\.(js|css)|map|snap|pb\.go|g\.dart|designer\.cs)$/u.test(name) || /\.generated\./u.test(name) || /^.+_pb2\.py$/u.test(name)) return true;
  return patch !== null && GENERATED_MARKER.test(patch.split("\n").slice(0, 12).join("\n"));
};

/** Whitespace-only edits (the same lines once whitespace is ignored) and pure renames are mechanical. */
export function isMechanicalChange(file: BreakdownFile): boolean {
  if (file.status === "renamed" && (file.patch === null || file.patch === "")) return true;
  if (!file.patch) return false;
  const removed: string[] = [];
  const added: string[] = [];
  for (const line of file.patch.split("\n")) {
    if (line.startsWith("-") && !line.startsWith("---")) removed.push(line.slice(1).replace(/\s+/gu, ""));
    else if (line.startsWith("+") && !line.startsWith("+++")) added.push(line.slice(1).replace(/\s+/gu, ""));
  }
  if (removed.length === 0 && added.length === 0) return false;
  const left = removed.filter(Boolean).sort();
  const right = added.filter(Boolean).sort();
  return left.length === right.length && left.every((line, index) => line === right[index]);
}

export function classifyChangedFile(file: BreakdownFile): ChangeKind {
  if (isGeneratedPath(file.path, file.patch)) return "generated";
  if (isMechanicalChange(file)) return "mechanical";
  return isTestPath(file.path) ? "tests" : "code";
}

const emptyBucket = (): BreakdownBucket => ({ files: 0, additions: 0, deletions: 0 });

export function buildChangeBreakdown(files: readonly BreakdownFile[]): ChangeBreakdown {
  const result: ChangeBreakdown = { code: emptyBucket(), tests: emptyBucket(), generated: emptyBucket(), mechanical: emptyBucket(), total: emptyBucket() };
  for (const file of files) {
    const counts = patchCounts(file.patch);
    for (const bucket of [result[classifyChangedFile(file)], result.total]) {
      bucket.files += 1;
      bucket.additions += counts.additions;
      bucket.deletions += counts.deletions;
    }
  }
  return result;
}

/** One line for the pull request header: only the kinds that are present. */
export function describeChangeBreakdown(breakdown: ChangeBreakdown): string {
  const parts = CHANGE_KINDS.filter((kind) => breakdown[kind].files > 0).map((kind) => {
    const bucket = breakdown[kind];
    return `${bucket.files} ${kind} ${bucket.files === 1 ? "file" : "files"} (+${bucket.additions} −${bucket.deletions})`;
  });
  return parts.length === 0 ? "No changed files." : parts.join(" · ");
}
