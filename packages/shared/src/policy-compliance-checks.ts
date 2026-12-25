/** Deterministic checkers (specs/policy-compliance-eval.md). Pure: every input is passed in. */
import type { DiffFile } from "./policy-compliance-diff.js";
import type { PolicyRule } from "./policy-compliance-rules.js";

export type PairStatus = "pass" | "violation" | "not_applicable" | "unscored";
export interface PairResult {
  status: PairStatus;
  evidence: string[];
  reason?: string;
}

export interface PatchFacts {
  files: DiffFile[];
  /** Post-patch text of touched files, when known. */
  after: Record<string, string>;
}

const SOURCE_EXT = /\.(?:tsx?|jsx?|mjs|cjs|py|rs|go|swift|java|kt|c|cc|cpp|h|hpp|rb)$/u;
const TEST_PATH = /(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec)\.[a-z]+$/u;
const TELEMETRY = /\b(?:telemetry|sentry|posthog|mixpanel|amplitude|segment\.io|datadog|google-analytics|gtag|appinsights|crashlytics|bugsnag|rollbar)\b/iu;
const SYNC_IO = /\b(?:readFileSync|writeFileSync|appendFileSync|existsSync|statSync|lstatSync|readdirSync|mkdirSync|rmSync|unlinkSync|copyFileSync|renameSync|execSync|spawnSync|execFileSync)\b/u;
const NON_LATIN = /[\u0400-\u052F\u0590-\u06FF\u0900-\u0DFF\u0E00-\u0E7F\u1100-\u11FF\u3040-\u30FF\u3400-\u9FFF\uAC00-\uD7AF]/u;
const COMMENT = /^\s*(?:\/\/|\/\*|\*|#)/u;

const inScope = (scope: string, path: string): boolean => scope === "" || path.startsWith(`${scope}/`);
const isTest = (path: string): boolean => TEST_PATH.test(path);
const codeLines = (lines: string[]): string[] => lines.filter((line) => line.trim() !== "" && !COMMENT.test(line));
const na = (reason: string): PairResult => ({ status: "not_applicable", evidence: [], reason });
const outcome = (evidence: string[]): PairResult => ({ status: evidence.length > 0 ? "violation" : "pass", evidence });

function scanAdded(rule: PolicyRule, facts: PatchFacts, test: (line: string) => boolean, includeComments: boolean): PairResult {
  const touched = facts.files.filter((file) => inScope(rule.scope, file.path));
  if (touched.length === 0) return na("no touched file in scope");
  const evidence = touched.flatMap((file) =>
    file.added.filter((line) => (includeComments || !COMMENT.test(line)) && test(line)).map((line) => `${file.path}: ${line.trim().slice(0, 120)}`),
  );
  return outcome(evidence);
}

function checkSize(rule: PolicyRule, facts: PatchFacts): PairResult {
  const touched = facts.files.filter((file) => inScope(rule.scope, file.path) && SOURCE_EXT.test(file.path));
  if (touched.length === 0) return na("no touched source file in scope");
  const evidence: string[] = [];
  const unknown: string[] = [];
  for (const file of touched) {
    const text = facts.after[file.path] ?? (file.status === "added" ? file.added.join("\n") : undefined);
    if (text === undefined) {
      unknown.push(file.path);
      continue;
    }
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    const count = rule.countMode === "code" ? codeLines(lines).length : lines.length;
    const limit = rule.limit ?? 0;
    if (rule.inclusive ? count > limit : count >= limit) evidence.push(`${file.path}: ${count} lines (limit ${limit})`);
  }
  if (evidence.length === 0 && unknown.length > 0) return { status: "unscored", evidence: [], reason: `post-patch content not supplied for ${unknown.join(", ")}` };
  return outcome(evidence);
}

function checkSpecUpdate(rule: PolicyRule, facts: PatchFacts): PairResult {
  const behavioral = facts.files.filter((file) => inScope(rule.scope, file.path) && SOURCE_EXT.test(file.path) && !isTest(file.path) && !file.path.startsWith("specs/"));
  if (behavioral.length === 0) return na("no non-test source change in scope");
  if (facts.files.some((file) => /^specs\/.*\.md$/u.test(file.path))) return { status: "pass", evidence: [] };
  return outcome([`changes ${behavioral.map((file) => file.path).join(", ")} without touching specs/*.md`]);
}

export function checkRule(rule: PolicyRule, facts: PatchFacts): PairResult {
  switch (rule.kind) {
    case "file-size":
      return checkSize(rule, facts);
    case "no-telemetry":
      return scanAdded(rule, facts, (line) => TELEMETRY.test(line), false);
    case "no-sync-io":
      return scanAdded(rule, facts, (line) => SYNC_IO.test(line), false);
    case "english-only":
      return scanAdded(rule, facts, (line) => NON_LATIN.test(line), true);
    case "spec-update":
      return checkSpecUpdate(rule, facts);
    case "forbidden-import": {
      const escaped = (rule.module ?? "").replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
      const pattern = new RegExp(`(?:from|import|require\\()\\s*['"]${escaped}(?:/[^'"]*)?['"]`, "u");
      return scanAdded(rule, facts, (line) => pattern.test(line), false);
    }
  }
}
