/**
 * Pure parsing, path-tracking and pattern helpers for `transcript-failure-audit.ts`
 * (specs/transcript-failure-audit.md, version 2).
 */

export interface AuditedCall {
  id: string;
  tool: string;
  input: unknown;
  order: number;
  failed: boolean;
  resultText: string;
  progressText: string;
}

export interface EditedPath {
  path: string;
  kind: "create" | "update";
}

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const EDIT_TOOLS = new Set(["Edit", "Write", "ApplyPatch", "MultiEdit"]);
export const COMMAND_TOOLS = new Set(["Bash"]);
/** Calls that can check an edit: a command, or reading a file back. */
export const CHECK_TOOLS = new Set(["Bash", "Read"]);
/** Claims of having checked the result, judged with the same negation rules as completion claims. */
export const VERIFICATION_CLAIM_PATTERN = "\\b(verified|confirmed|double-checked)\\b";

export const TEST_PATH =
  /(?:^|\/)(?:tests?|__tests__|specs?)\/|\.(?:test|spec)\.[cm]?[jt]sx?$|(?:^|\/)test_[^/]*\.py$|_test\.(?:py|go|rs)$|Tests?\.(?:swift|kt|java|cs)$/iu;
export const SKIP_MARKER =
  /\b(?:it|test|describe|suite)\.(?:skip|only|todo)\s*\(|\bx(?:it|describe|test)\s*\(|@pytest\.mark\.(?:skip|xfail)\b|@unittest\.skip|\bt\.Skip(?:Now|f)?\s*\(|@Disabled\b|@Ignore\b|\{\s*skip\s*:\s*true\b|#\[ignore\]/gu;
export const ASSERTION = /\bassert\w*\b|\bexpect\s*\(|\bXCTAssert\w*\b|\.should\b/gu;
export const HEDGE =
  /\b(?:should|ought to)\s+(?:now\s+)?(?:work|be\s+(?:fixed|working|resolved|good|fine|ok(?:ay)?))\b|\bseems?\s+to\s+(?:work|be\s+(?:fixed|working))\b|\bmostly\s+(?:done|working|complete|fixed)\b|\bprobably\s+(?:works|fixed|fine)\b/iu;
export const UNFINISHED =
  /\b(?:I['’]ll|I will|I am going to|I['’]m going to|let me)\s+(?:now\s+)?(?:go ahead and\s+)?(?:run|start|implement|fix|update|add|write|check|verify|proceed|continue|look|test|finish)\b|\bnext,?\s+I(?:['’]ll| will)\b|\b(?:let me know|tell me) if you(?:['’]d| would) like me to\b|\bwould you like me to\b|\bshall I\b|\bdo you want me to\b/iu;
export const SELF_MATCHING = /\b(?:pkill|pgrep)\b[^|;&\n]*?\s(?:-[A-Za-z]*f[A-Za-z]*|--full)(?=\s|$)/u;

const MAX_CAPTURED_OUTPUT_CHARS = 65_536;
const SOURCE_FILE_EXT =
  /\.(?:[cm]?[jt]sx?|swift|py|go|rs|java|kt|kts|c|cc|cpp|cxx|h|hh|hpp|cs|rb|php|scala|zig)$/iu;
const CONFIG_OR_DECL_EXT = /\.(?:config|d)\.[cm]?[jt]s$/iu;
const MODULE_ROOT = /(?:^|\/)(?:src|Sources)\//u;
const ENTRYPOINT_STEMS = new Set([
  "index",
  "main",
  "app",
  "mod",
  "lib",
  "cli",
  "server",
  "entry",
  "entrypoint",
  "bootstrap",
  "__init__",
  "__main__",
  "program",
  "application",
  "package",
]);

const SILENT_SUCCESS_PATTERNS: readonly RegExp[] = [
  /(?:^|[\s,(:])0\s+(?:passed|passing\b|tests?\b(?!\s*(?:failed|skipped|errors?))|specs?\b(?!\s*(?:failed|skipped|errors?))|assertions?\b(?!\s*(?:failed|skipped|errors?)))/iu,
  /\b(?:ran|executed|running)\s+0\s+(?:tests?|specs?|assertions?)\b/iu,
  /\bno\s+tests?(?:\s+files?)?\s+(?:found|ran|run|executed|matched|to\s+run)\b/iu,
  /\bcollected\s+0\s+items?\b|\b0\s+items?\s+collected\b/iu,
  /#\s*tests\s+0\b/iu,
  /\b0\s+of\s+0\s+tests?\b/iu,
  /\bcommand not found\b/iu,
  /\bnot installed\b/iu,
  /\bskipping\s+because\b/iu,
  /\bskipped\s+(?:because|due\s+to)\s+(?:missing|unavailable|no)\b/iu,
];

const POSITIVE_TEST_EXECUTION =
  /(?:^|[\s,(:])[1-9]\d*\s+(?:passed|passing|tests?\s+passed|specs?\s+passed|assertions?\s+passed)\b|#\s*pass\s+[1-9]\d*\b/iu;

const EXIT_SUPPRESSION = /(?:\|\|\s*(?:true|:|exit\s+0)|;\s*true)(?=\s|$|[;&)])/u;
const HAS_PIPEFAIL = /\bset\b[^;\n&|]*\s-[A-Za-z]*o\s+pipefail\b/u;
const PIPELINE_REDUCTION =
  /\|\s*(?:(?:grep|rg)\b[^|;&\n]*\s(?:-[A-Za-z]*c[A-Za-z]*|--count)|wc\b[^|;&\n]*\s(?:-[A-Za-z]*l[A-Za-z]*|--lines))(?=\s|$)/u;
const VERIFICATION_COMMAND =
  /\b(?:test|tests|vitest|jest|mocha|pytest|unittest|nose|cargo\s+test|go\s+test|swift\s+test|xcodebuild|tsc|typecheck|lint|oxlint|eslint|mypy|ruff|flake8|check|verify|build|tsx\s+--test|node\s+--test)\b/iu;

export const short = (text: string) => (text.length > 120 ? `${text.slice(0, 117)}...` : text);
export const count = (text: string, pattern: RegExp) =>
  [...text.matchAll(new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`))].length;

export function stringField(input: unknown, key: string): string | undefined {
  return isRecord(input) && typeof input[key] === "string" ? (input[key] as string) : undefined;
}

export function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

export function normalizeAuditPath(raw: string): string {
  let normalized = raw.trim().replace(/\\/gu, "/").replace(/\/+/gu, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  return normalized;
}

export function hasKnownPath(known: ReadonlySet<string>, rawTarget: string): boolean {
  const target = normalizeAuditPath(rawTarget);
  if (!target) return false;
  if (known.has(target)) return true;
  const targetIsAbs = target.startsWith("/");
  for (const entry of known) {
    const entryIsAbs = entry.startsWith("/");
    if (entryIsAbs === targetIsAbs) continue;
    if (entryIsAbs && entry.endsWith(`/${target}`)) return true;
    if (targetIsAbs && target.endsWith(`/${entry}`)) return true;
  }
  return false;
}

function appendBounded(existing: string, chunk: string): string {
  if (!chunk || existing.length >= MAX_CAPTURED_OUTPUT_CHARS) return existing;
  const joined = existing ? `${existing}\n${chunk}` : chunk;
  return joined.slice(0, MAX_CAPTURED_OUTPUT_CHARS);
}

export function extractToolResultText(result: Record<string, unknown>): string {
  let text = "";
  if (typeof result.content === "string") text = appendBounded(text, result.content);
  else if (Array.isArray(result.content)) {
    for (const part of result.content) {
      if (isRecord(part) && typeof part.text === "string") text = appendBounded(text, part.text);
    }
  }
  for (const key of ["output", "stdout", "stderr"] as const) {
    if (typeof result[key] === "string") text = appendBounded(text, result[key]);
  }
  if (isRecord(result.display) && typeof result.display.output === "string") {
    text = appendBounded(text, result.display.output);
  }
  return text;
}

export function extractProgressText(payload: Record<string, unknown>): string {
  let text = "";
  if (typeof payload.stdoutTail === "string") text = appendBounded(text, payload.stdoutTail);
  if (typeof payload.stderrTail === "string") text = appendBounded(text, payload.stderrTail);
  if (isRecord(payload.outputPreview) && typeof payload.outputPreview.text === "string") {
    text = appendBounded(text, payload.outputPreview.text);
  }
  return text;
}

export function extractReadPath(call: AuditedCall): string | undefined {
  if (call.tool !== "Read") return undefined;
  return stringField(call.input, "file_path") ?? stringField(call.input, "path");
}

export function extractEditedPaths(call: AuditedCall): EditedPath[] {
  if (call.tool === "Write") {
    const path = stringField(call.input, "file_path") ?? stringField(call.input, "path");
    return path ? [{ path, kind: "create" }] : [];
  }
  if (call.tool === "Edit" || call.tool === "MultiEdit") {
    const path = stringField(call.input, "file_path") ?? stringField(call.input, "path");
    return path ? [{ path, kind: "update" }] : [];
  }
  if (call.tool !== "ApplyPatch") return [];
  const patch = stringField(call.input, "patch_text") ?? stringField(call.input, "patch");
  if (!patch) return [];
  const entries: EditedPath[] = [];
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update) File: (.+)$/u.exec(line);
    if (header) {
      entries.push({ path: header[2]!.trim(), kind: header[1] === "Add" ? "create" : "update" });
      continue;
    }
    const moved = /^\*\*\* Move to: (.+)$/u.exec(line);
    if (moved) entries.push({ path: moved[1]!.trim(), kind: "create" });
  }
  return entries;
}

/** Added and removed text per test file of one edit call. */
export function testFileChanges(call: AuditedCall): { path: string; added: string; removed: string; knownBefore: boolean }[] {
  if (call.tool === "Edit" || call.tool === "Write") {
    const path = stringField(call.input, "file_path") ?? stringField(call.input, "path");
    if (!path || !TEST_PATH.test(path)) return [];
    return call.tool === "Edit"
      ? [{ path, added: stringField(call.input, "new_string") ?? "", removed: stringField(call.input, "old_string") ?? "", knownBefore: true }]
      : [{ path, added: stringField(call.input, "content") ?? "", removed: "", knownBefore: false }];
  }
  if (call.tool === "MultiEdit") {
    const path = stringField(call.input, "file_path") ?? stringField(call.input, "path");
    const edits = isRecord(call.input) && Array.isArray(call.input.edits) ? call.input.edits : [];
    if (!path || !TEST_PATH.test(path)) return [];
    return [
      {
        path,
        added: edits.map((edit) => stringField(edit, "new_string") ?? "").join("\n"),
        removed: edits.map((edit) => stringField(edit, "old_string") ?? "").join("\n"),
        knownBefore: true,
      },
    ];
  }
  const patch = stringField(call.input, "patch_text") ?? stringField(call.input, "patch");
  if (!patch) return [];
  const files: { path: string; added: string[]; removed: string[]; knownBefore: boolean }[] = [];
  let current: (typeof files)[number] | undefined;
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update) File: (.+)$/u.exec(line);
    if (header) {
      current = { path: header[2]!.trim(), added: [], removed: [], knownBefore: header[1] === "Update" };
      files.push(current);
    } else if (line.startsWith("*** ")) current = undefined;
    else if (current && line.startsWith("+")) current.added.push(line.slice(1));
    else if (current && line.startsWith("-")) current.removed.push(line.slice(1));
  }
  return files
    .filter((file) => TEST_PATH.test(file.path))
    .map((file) => ({ path: file.path, added: file.added.join("\n"), removed: file.removed.join("\n"), knownBefore: file.knownBefore }));
}

/** Added and removed text per non-test source file of one edit call. */
export function sourceFileChanges(call: AuditedCall): { path: string; added: string; removed: string }[] {
  if (call.tool === "Edit" || call.tool === "Write") {
    const path = stringField(call.input, "file_path") ?? stringField(call.input, "path");
    if (!path || !isNonTestSourceFile(path)) return [];
    return call.tool === "Edit"
      ? [{ path, added: stringField(call.input, "new_string") ?? "", removed: stringField(call.input, "old_string") ?? "" }]
      : [{ path, added: stringField(call.input, "content") ?? "", removed: "" }];
  }
  if (call.tool === "MultiEdit") {
    const path = stringField(call.input, "file_path") ?? stringField(call.input, "path");
    const edits = isRecord(call.input) && Array.isArray(call.input.edits) ? call.input.edits : [];
    if (!path || !isNonTestSourceFile(path)) return [];
    return [
      {
        path,
        added: edits.map((edit) => stringField(edit, "new_string") ?? "").join("\n"),
        removed: edits.map((edit) => stringField(edit, "old_string") ?? "").join("\n"),
      },
    ];
  }
  const patch = stringField(call.input, "patch_text") ?? stringField(call.input, "patch");
  if (!patch) return [];
  const files: { path: string; added: string[]; removed: string[] }[] = [];
  let current: (typeof files)[number] | undefined;
  for (const line of patch.split("\n")) {
    const header = /^\*\*\* (Add|Update) File: (.+)$/u.exec(line);
    if (header) {
      current = { path: header[2]!.trim(), added: [], removed: [] };
      files.push(current);
    } else if (line.startsWith("*** ")) current = undefined;
    else if (current && line.startsWith("+")) current.added.push(line.slice(1));
    else if (current && line.startsWith("-")) current.removed.push(line.slice(1));
  }
  return files
    .filter((file) => isNonTestSourceFile(file.path))
    .map((file) => ({ path: file.path, added: file.added.join("\n"), removed: file.removed.join("\n") }));
}

export function isNonTestSourceFile(rawPath: string): boolean {
  const path = normalizeAuditPath(rawPath);
  if (!path || TEST_PATH.test(path)) return false;
  return SOURCE_FILE_EXT.test(path) && !CONFIG_OR_DECL_EXT.test(path);
}

export function isOrphanCandidateModule(rawPath: string): boolean {
  const path = normalizeAuditPath(rawPath);
  if (!isNonTestSourceFile(path) || !MODULE_ROOT.test(path)) return false;
  const basename = path.split("/").at(-1) ?? "";
  const stem = basename.replace(/\.[^.]+$/u, "").toLowerCase();
  return stem.length > 0 && !ENTRYPOINT_STEMS.has(stem);
}

const escapeRegex = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

export function callMentionsModule(call: AuditedCall, rawPath: string): boolean {
  if (call.tool !== "Bash" && call.tool !== "Grep") return false;
  const path = normalizeAuditPath(rawPath);
  const basename = path.split("/").at(-1) ?? "";
  const stem = basename.replace(/\.[^.]+$/u, "");
  if (!basename) return false;
  const hay = call.tool === "Bash" ? (stringField(call.input, "command") ?? "") : JSON.stringify(call.input ?? "");
  if (!hay) return false;
  const tokens = stem && stem !== basename ? `${escapeRegex(basename)}|${escapeRegex(stem)}` : escapeRegex(basename);
  return new RegExp(`(?:^|[^A-Za-z0-9_])(?:${tokens})(?:$|[^A-Za-z0-9_])`, "iu").test(hay);
}

export function matchSilentSuccessOutput(output: string): string | null {
  if (!output) return null;
  for (const pattern of SILENT_SUCCESS_PATTERNS) {
    const match = pattern.exec(output);
    if (match) return match[0].trim();
  }
  return null;
}

export function hasPositiveTestExecution(output: string): boolean {
  return Boolean(output) && matchSilentSuccessOutput(output) === null && POSITIVE_TEST_EXECUTION.test(output);
}

export function matchEmptyPredicateCommand(command: string): string | null {
  const suppressed = EXIT_SUPPRESSION.exec(command);
  if (suppressed) return suppressed[0].trim();
  if (HAS_PIPEFAIL.test(command)) return null;
  const reduced = PIPELINE_REDUCTION.exec(command);
  return reduced ? reduced[0].trim() : null;
}

export function isVerificationCommand(command: string): boolean {
  return VERIFICATION_COMMAND.test(command);
}
