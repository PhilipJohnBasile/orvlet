// ============================================================
// security_scan — local static scan for secrets and dangerous patterns (specs/security-scan.md).
// Read-only; no network. Dependency advisories need offline data, and none is bundled.
// ============================================================

import { isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  isFileSystemPortError,
  SECURITY_SCAN_TOOL_NAME,
  SecurityScanInputJsonSchema,
  SecurityScanInputSchema,
  SecurityScanOutputJsonSchema,
  SecurityScanOutputSchema,
  type SecurityScanBaselineSummary,
  type SecurityScanFinding,
  type SecurityScanOutput,
  type SecurityScanSteering,
} from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import { toolTrace } from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import {
  compareToBaseline,
  fingerprintFindings,
  readBaseline,
  resolveBaselinePath,
  type RawSecurityFinding,
} from "../security-scan/baseline.js";
import { scanText } from "../security-scan/rules.js";
import { ScopedGuidance } from "../security-scan/scoped-guidance.js";
import type { ToolEntry, ToolExecutionContext, ToolHandler, ToolHandlerFailure } from "../types.js";

export const SECURITY_SCAN_MAX_FILES = 5_000;
export const SECURITY_SCAN_MAX_FILE_BYTES = 1024 * 1024;
const DEFAULT_MAX_FINDINGS = 100;
const SKIPPED_FOLDERS = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "vendor"]);
const ADVISORY_NOTE =
  "Dependency advisories: skipped — no offline advisory data is bundled, and Orvlet does not download it.";
const HEURISTIC_NOTE =
  "Findings are heuristic leads to review, not proof; no finding does not mean the code is safe.";

const DESCRIPTION = [
  "Scans the workspace (or only the lines added by uncommitted changes) for hard-coded secrets and dangerous code",
  "patterns: eval/exec with input, SQL built from strings, disabled TLS verification, shell=True, path joins with",
  "request input. Local and read-only; secret values are redacted in the results. Findings are leads to review.",
  "Each finding has a fingerprint; with baseline (a workspace file such as .orvlet/security-baseline.json) only",
  "findings not in the baseline are listed. security_baseline records the baseline.",
].join(" ");

const SEVERITY_ORDER = { high: 0, medium: 1, low: 2 } as const;

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

function isInsideSkippedFolder(root: string, file: string): boolean {
  return relative(root, file)
    .split(sep)
    .slice(0, -1)
    .some((segment) => SKIPPED_FOLDERS.has(segment));
}

function shownPath(context: ToolExecutionContext, file: string): string {
  const rel = relative(context.workingDirectory, file);
  return rel && !rel.startsWith("..") && !isAbsolute(rel) ? rel : file;
}

interface Target {
  path: string;
  /** Only these 1-based lines (changes scope); absent means the whole file. */
  lines?: Set<number>;
}

interface TargetList {
  targets: Target[];
  secretFilesSkipped: number;
  truncated: boolean;
  notes: string[];
}

async function listWorkspaceTargets(context: ToolExecutionContext, target: string, isDirectory: boolean): Promise<TargetList> {
  if (!isDirectory) return { targets: [{ path: target }], secretFilesSkipped: 0, truncated: false, notes: [] };
  const listed = await context.fileSystemPort!.searchFiles(
    { path: target, pattern: "**/*", maxResults: SECURITY_SCAN_MAX_FILES * 4, trace: toolTrace(context) },
    { signal: context.abortSignal },
  );
  let secretFilesSkipped = 0;
  const files: string[] = [];
  for (const entry of listed.files) {
    const file = isAbsolute(entry) ? entry : resolve(target, entry);
    if (isInsideSkippedFolder(target, file)) continue;
    if (isSecretFilePath(file)) {
      secretFilesSkipped += 1;
      continue;
    }
    files.push(file);
  }
  files.sort();
  return {
    targets: files.slice(0, SECURITY_SCAN_MAX_FILES).map((path) => ({ path })),
    secretFilesSkipped,
    truncated: listed.truncated || files.length > SECURITY_SCAN_MAX_FILES,
    notes: [],
  };
}

/** Added line numbers per file from `git diff --unified=0` output, paths relative to the cwd. */
export function parseAddedLines(diff: string): Map<string, Set<number>> {
  const added = new Map<string, Set<number>>();
  let current: Set<number> | null = null;
  for (const line of diff.split("\n")) {
    if (line.startsWith("+++ ")) {
      const name = line.slice(4).trim();
      current = name === "/dev/null" ? null : new Set<number>();
      if (current) added.set(name.startsWith("b/") ? name.slice(2) : name, current);
      continue;
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(line);
    if (hunk && current) {
      const start = Number(hunk[1]);
      const count = hunk[2] === undefined ? 1 : Number(hunk[2]);
      for (let offset = 0; offset < count; offset += 1) current.add(start + offset);
    }
  }
  return added;
}

async function listChangedTargets(context: ToolExecutionContext, target: string): Promise<TargetList | ToolHandlerFailure> {
  const pathspec = relative(context.workspaceRoot, target) || ".";
  const diff = await runReadOnlyGit(
    context,
    ["diff", "HEAD", "--relative", "--unified=0", "--no-color", "--no-ext-diff", "--no-renames", "--", pathspec],
    { toolName: SECURITY_SCAN_TOOL_NAME, maxBytes: 16 * 1024 * 1024 },
  );
  if (!diff.ok) return failure(`The changes could not be read with Git (${diff.message}). Use scope "workspace" instead.`);
  const untracked = await runReadOnlyGit(context, ["ls-files", "--others", "--exclude-standard", "-z", "--", pathspec], {
    toolName: SECURITY_SCAN_TOOL_NAME,
  });
  const targets: Target[] = [];
  let secretFilesSkipped = 0;
  const consider = (relativePath: string, lines?: Set<number>) => {
    const path = join(context.workspaceRoot, relativePath);
    if (isInsideSkippedFolder(context.workspaceRoot, path)) return;
    if (isSecretFilePath(path)) {
      secretFilesSkipped += 1;
      return;
    }
    targets.push({ path, ...(lines ? { lines } : {}) });
  };
  for (const [path, lines] of parseAddedLines(diff.stdout)) if (lines.size > 0) consider(path, lines);
  const notes: string[] = [];
  if (untracked.ok) for (const path of untracked.stdout.split("\0").filter(Boolean)) consider(path);
  else notes.push(`Untracked files were not scanned (${untracked.message}).`);
  targets.sort((left, right) => left.path.localeCompare(right.path));
  return {
    targets: targets.slice(0, SECURITY_SCAN_MAX_FILES),
    secretFilesSkipped,
    truncated: targets.length > SECURITY_SCAN_MAX_FILES,
    notes,
  };
}

export interface CollectedSecurityFindings {
  /** Every finding with its fingerprint, in severity, file and line order. */
  findings: SecurityScanFinding[];
  filesScanned: number;
  skippedFiles: number;
  secretFilesSkipped: number;
  truncated: boolean;
  notes: string[];
  /** What scoped SECURITY.md files changed (specs/security-scan.md, "Scoped SECURITY.md"). */
  steering?: SecurityScanSteering;
}

async function readGuidanceFile(context: ToolExecutionContext, relativeFile: string): Promise<string | undefined> {
  try {
    const read = await context.fileSystemPort!.readTextFile(
      { path: join(context.workspaceRoot, relativeFile), maxBytes: 64 * 1024, trace: toolTrace(context) },
      { signal: context.abortSignal },
    );
    return read.content;
  } catch {
    return undefined;
  }
}

/** The scan shared by security_scan and security_baseline (specs/security-scan.md). */
export async function collectSecurityFindings(
  context: ToolExecutionContext,
  request: { path?: string; scope: "workspace" | "changes" },
): Promise<CollectedSecurityFindings | ToolHandlerFailure> {
  if (!context.fileSystemPort) return failure("security_scan needs file access in this session.");
  const target = resolveWorkspacePath({
    inputPath: request.path?.trim() || ".",
    operation: "read",
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  let isDirectory: boolean;
  try {
    isDirectory = (await context.fileSystemPort.stat({ path: target, trace: toolTrace(context) }, { signal: context.abortSignal })).kind === "directory";
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return failure(`${request.path ?? target} does not exist.`);
    throw error;
  }
  const listed = request.scope === "changes" ? await listChangedTargets(context, target) : await listWorkspaceTargets(context, target, isDirectory);
  if ("result" in listed) return listed;

  const findings: RawSecurityFinding[] = [];
  const guidance = new ScopedGuidance((file) => readGuidanceFile(context, file));
  let filesScanned = 0;
  let skippedFiles = 0;
  for (const [index, entry] of listed.targets.entries()) {
    if (index > 0 && index % 50 === 0) await new Promise<void>((done) => setImmediate(done));
    if (context.abortSignal.aborted) break;
    let content: string;
    try {
      const read = await context.fileSystemPort.readTextFile(
        { path: entry.path, maxBytes: SECURITY_SCAN_MAX_FILE_BYTES, trace: toolTrace(context) },
        { signal: context.abortSignal },
      );
      if (read.truncated || read.sizeBytes > SECURITY_SCAN_MAX_FILE_BYTES || read.content.slice(0, 8192).includes("\0")) {
        skippedFiles += 1;
        continue;
      }
      content = read.content;
    } catch {
      skippedFiles += 1;
      continue;
    }
    const workspaceFile = relative(context.workspaceRoot, entry.path).split(sep).join("/");
    if (!workspaceFile.startsWith("..") && (await guidance.ignoresFile(workspaceFile))) continue;
    filesScanned += 1;
    const raw = scanText(shownPath(context, entry.path), content, entry.lines);
    findings.push(...(workspaceFile.startsWith("..") ? raw : await guidance.steer(workspaceFile, raw)));
  }
  const fingerprinted = fingerprintFindings(findings).sort(
    (left, right) =>
      SEVERITY_ORDER[left.severity] - SEVERITY_ORDER[right.severity] ||
      left.file.localeCompare(right.file) ||
      left.line - right.line,
  );
  return {
    findings: fingerprinted,
    filesScanned,
    skippedFiles,
    secretFilesSkipped: listed.secretFilesSkipped,
    truncated: listed.truncated,
    notes: [...listed.notes, ...(listed.truncated ? [`Only the first ${SECURITY_SCAN_MAX_FILES} files were scanned; narrow path.`] : [])],
    ...(guidance.summary() ? { steering: guidance.summary()! } : {}),
  };
}

async function baselineSummary(
  context: ToolExecutionContext,
  baselinePath: string,
  findings: SecurityScanFinding[],
): Promise<{ findings: SecurityScanFinding[]; summary: SecurityScanBaselineSummary } | ToolHandlerFailure> {
  const path = resolveBaselinePath(context, baselinePath, "read");
  if (typeof path !== "string") return failure(path.error);
  const read = await readBaseline(context, path, shownPath(context, path));
  if (read.status === "missing") {
    return { findings, summary: { path: read.path, status: "missing", known: 0, dismissed: 0, resolved: 0, message: "The baseline file does not exist yet; every finding is new. Record it with security_baseline." } };
  }
  if (read.status === "invalid") {
    return { findings, summary: { path: read.path, status: "invalid", known: 0, dismissed: 0, resolved: 0, message: `${read.message} Every finding is shown as new.` } };
  }
  const compared = compareToBaseline(findings, read.file);
  return {
    findings: compared.newFindings,
    summary: { path: read.path, status: "compared", known: compared.known, dismissed: compared.dismissed, ...(compared.falsePositive > 0 ? { falsePositive: compared.falsePositive } : {}), resolved: compared.resolved },
  };
}

const securityScanHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityScanInputSchema.parse(input);
  const scope = parsed.scope ?? "workspace";
  const maxFindings = parsed.max_findings ?? DEFAULT_MAX_FINDINGS;
  const collected = await collectSecurityFindings(context, { ...(parsed.path === undefined ? {} : { path: parsed.path }), scope });
  if ("result" in collected) return collected;
  let findings = collected.findings;
  let baseline: SecurityScanBaselineSummary | undefined;
  if (parsed.baseline !== undefined) {
    const compared = await baselineSummary(context, parsed.baseline, findings);
    if ("result" in compared) return compared;
    findings = compared.findings;
    baseline = compared.summary;
  }
  const output: SecurityScanOutput = {
    scope,
    findings: findings.slice(0, maxFindings),
    truncated: collected.truncated || findings.length > maxFindings,
    filesScanned: collected.filesScanned,
    secretFilesSkipped: collected.secretFilesSkipped,
    skippedFiles: collected.skippedFiles,
    advisories: "skipped",
    notes: collected.notes,
    ...(baseline ? { baseline } : {}),
    ...(collected.steering ? { steering: collected.steering } : {}),
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityScanOutputSchema.safeParse(output);
  if (!parsed.success) return "The scan produced no readable result.";
  const data = parsed.data;
  const lines: string[] = [];
  const onlyAdded = data.scope === "changes" ? " (added lines only)" : "";
  const fresh = data.baseline ? " new" : "";
  if (data.findings.length === 0) lines.push(`No${fresh} findings in ${data.filesScanned} scanned file(s)${onlyAdded}.`);
  else {
    const counts = { high: 0, medium: 0, low: 0 };
    for (const finding of data.findings) counts[finding.severity] += 1;
    lines.push(
      `${data.findings.length}${data.truncated ? "+" : ""}${fresh} finding(s) in ${data.filesScanned} scanned file(s)${onlyAdded}: ${counts.high} high, ${counts.medium} medium, ${counts.low} low.`,
    );
    for (const finding of data.findings) {
      lines.push(
        `${finding.file}:${finding.line} [${finding.severity}] ${finding.rule} — ${finding.message} (${finding.fingerprint})`,
        `    ${finding.snippet}`,
      );
    }
    if (data.truncated) lines.push("More findings exist: narrow path or raise max_findings.");
  }
  if (data.baseline) {
    const b = data.baseline;
    lines.push(
      b.status === "compared"
        ? `Baseline ${b.path}: ${b.known} known and ${b.dismissed} dismissed finding(s) not listed${b.falsePositive ? ` (${b.falsePositive} recorded as false positives)` : ""}; ${b.resolved} baseline entr${b.resolved === 1 ? "y" : "ies"} no longer found.`
        : `Baseline ${b.path}: ${b.message ?? b.status}`,
    );
  }
  if (data.steering) {
    const st = data.steering;
    lines.push(
      `SECURITY.md steering (${st.files.join(", ")}): ${st.suppressedFindings} finding(s) left out by ignore-rule or focus, ${st.ignoredFiles} file(s) ignored by path, ${st.adjustedFindings} severity change(s).`,
      ...st.guidance.map((line) => `Guidance ${line}`),
    );
  }
  if (data.secretFilesSkipped > 0) lines.push(`Left out ${data.secretFilesSkipped} file(s) that may contain secrets (for example .env).`);
  if (data.skippedFiles > 0) lines.push(`Skipped ${data.skippedFiles} binary, unreadable or larger than 1 MiB file(s).`);
  lines.push(...data.notes, ADVISORY_NOTE, HEURISTIC_NOTE);
  return lines.join("\n");
}

export const securityScanToolEntry: ToolEntry = {
  capability: "Local static scan for secrets and dangerous code patterns",
  metadata: {
    name: SECURITY_SCAN_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 120_000,
    maxOutputBytes: 200_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: securityScanHandler,
  formatModelContent,
  inputSchema: SecurityScanInputJsonSchema,
  outputSchema: SecurityScanOutputJsonSchema,
  runtimeInputSchema: SecurityScanInputSchema,
  runtimeOutputSchema: SecurityScanOutputSchema,
  permission: {
    permission: "read",
    reason: "security_scan only reads files (and, for changes, the Git diff)",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["path", "input"],
    alwaysAllowPatternSources: ["path", "input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 200_000, maxModelBytes: 100_000, strategy: "truncate", preview: { maxBytes: 100_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_scan was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
