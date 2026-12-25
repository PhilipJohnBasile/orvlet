// security_compare logic (specs/security-workflows.md, "security_compare"): two scans of a repository
// side by side. A side is a scan of the workspace now, a scan of a Git revision, or a baseline file.

import type { SecurityCompareEntry, SecurityScanFinding, SecurityScanSource } from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { runReadOnlyGit } from "../git-read.js";
import { readBaseline, resolveBaselinePath, fingerprintFindings, type RawSecurityFinding } from "../security-scan/baseline.js";
import { scanText } from "../security-scan/rules.js";
import { resolveCommit } from "../security-validation/files.js";
import type { ToolExecutionContext, ToolHandlerFailure } from "../types.js";
import { collectSecurityFindings } from "../handlers/security-scan.js";

const TOOL = "security_compare";
const MAX_REVISION_FILES = 1_500;
const MAX_FILE_BYTES = 1024 * 1024;
const SKIPPED = new Set(["node_modules", ".git", "dist", "build", "out", "coverage", ".next", ".turbo", ".cache", "vendor"]);

export interface ScannedSide {
  label: string;
  entries: SecurityCompareEntry[];
  filesScanned?: number;
  notes: string[];
  truncated: boolean;
}

function fromFinding(finding: SecurityScanFinding): SecurityCompareEntry {
  return { fingerprint: finding.fingerprint, rule: finding.rule, file: finding.file, line: finding.line, severity: finding.severity, snippet: finding.snippet };
}

async function revisionSide(context: ToolExecutionContext, revision: string, path: string | undefined): Promise<ScannedSide | ToolHandlerFailure> {
  const commit = await resolveCommit(context, TOOL, revision);
  if ("error" in commit) return { result: false, errorCode: 1, message: commit.error };
  const pathspec = path?.trim() || ".";
  const listed = await runReadOnlyGit(context, ["ls-tree", "-r", "-z", "--name-only", commit.commit, "--", pathspec], { toolName: TOOL, maxBytes: 16 * 1024 * 1024 });
  if (!listed.ok) return { result: false, errorCode: 1, message: `The files of ${revision} could not be listed (${listed.message}).` };
  const files = listed.stdout.split("\0").filter((file) => file && !file.split("/").slice(0, -1).some((part) => SKIPPED.has(part)) && !isSecretFilePath(file));
  const notes: string[] = [];
  const raw: RawSecurityFinding[] = [];
  let scanned = 0;
  for (const [index, file] of files.slice(0, MAX_REVISION_FILES).entries()) {
    if (context.abortSignal.aborted) break;
    if (index > 0 && index % 50 === 0) await new Promise<void>((done) => setImmediate(done));
    const content = await runReadOnlyGit(context, ["show", `${commit.commit}:./${file}`], { toolName: TOOL, maxBytes: MAX_FILE_BYTES });
    if (!content.ok || content.stdout.slice(0, 8192).includes("\0")) continue;
    scanned += 1;
    raw.push(...scanText(file, content.stdout));
  }
  const truncated = files.length > MAX_REVISION_FILES;
  if (truncated) notes.push(`Only the first ${MAX_REVISION_FILES} files of ${revision} were scanned; narrow path.`);
  return { label: `revision ${commit.commit.slice(0, 12)}`, entries: fingerprintFindings(raw).map(fromFinding), filesScanned: scanned, notes, truncated };
}

/** One side of the comparison. */
export async function scanSide(context: ToolExecutionContext, source: SecurityScanSource, path: string | undefined): Promise<ScannedSide | ToolHandlerFailure> {
  if (source.kind === "workspace") {
    const collected = await collectSecurityFindings(context, { ...(path === undefined ? {} : { path }), scope: "workspace" });
    if ("result" in collected) return collected;
    return { label: "workspace now", entries: collected.findings.map(fromFinding), filesScanned: collected.filesScanned, notes: collected.notes, truncated: collected.truncated };
  }
  if (!source.value) return { result: false, errorCode: 1, message: `A ${source.kind} source needs a value.` };
  if (source.kind === "revision") return revisionSide(context, source.value, path);
  const resolved = resolveBaselinePath(context, source.value, "read");
  if (typeof resolved !== "string") return { result: false, errorCode: 1, message: resolved.error };
  const read = await readBaseline(context, resolved, source.value);
  if (read.status !== "compared") {
    return { result: false, errorCode: 1, message: read.status === "missing" ? `${source.value} does not exist.` : read.message };
  }
  return {
    label: `baseline ${source.value}`,
    entries: read.file.findings.map((entry) => ({ fingerprint: entry.fingerprint, rule: entry.rule, file: entry.file, ...(entry.reason === "false_positive" ? { feedback: "false_positive" as const } : {}) })),
    notes: [],
    truncated: false,
  };
}

export interface Comparison {
  onlyInBase: SecurityCompareEntry[];
  onlyInHead: SecurityCompareEntry[];
  inBothEntries: SecurityCompareEntry[];
  falsePositives: string[];
}

/** Set comparison by fingerprint; `feedback` fingerprints are marked on every entry that carries them. */
export function compareSides(base: readonly SecurityCompareEntry[], head: readonly SecurityCompareEntry[], feedback: ReadonlySet<string>): Comparison {
  const mark = (entry: SecurityCompareEntry): SecurityCompareEntry => (feedback.has(entry.fingerprint) ? { ...entry, feedback: "false_positive" } : entry);
  const baseSet = new Map(base.map((entry) => [entry.fingerprint, entry]));
  const headSet = new Map(head.map((entry) => [entry.fingerprint, entry]));
  const falsePositives = new Set<string>();
  const noteFeedback = (entry: SecurityCompareEntry): SecurityCompareEntry => {
    const marked = mark(entry);
    if (marked.feedback) falsePositives.add(entry.fingerprint);
    return marked;
  };
  return {
    onlyInBase: base.filter((entry) => !headSet.has(entry.fingerprint)).map(noteFeedback),
    onlyInHead: head.filter((entry) => !baseSet.has(entry.fingerprint)).map(noteFeedback),
    inBothEntries: head.filter((entry) => baseSet.has(entry.fingerprint)).map(noteFeedback),
    falsePositives: [...falsePositives].sort(),
  };
}
