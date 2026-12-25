// Finding fingerprints and the security baseline file (specs/security-scan.md, "Fingerprints and
// the baseline"). Pure logic plus one read through the file-system port; the write lives in the
// security_baseline tool.

import { createHash } from "node:crypto";
import { isAbsolute, relative, sep } from "node:path";
import {
  isFileSystemPortError,
  SECURITY_BASELINE_MAX_ENTRIES,
  SecurityBaselineFileSchema,
  type SecurityBaselineEntry,
  type SecurityBaselineFile,
  type SecurityScanFinding,
} from "@orvlet/contracts";
import { isSecretFilePath } from "../../permission/secret-files.js";
import { toolTrace } from "../multi-file-change.js";
import { resolveWorkspacePath } from "../path-policy.js";
import type { ToolExecutionContext } from "../types.js";

/** A finding before fingerprinting. `lineDigest` is internal and never leaves the scan. */
export type RawSecurityFinding = Omit<SecurityScanFinding, "fingerprint"> & { lineDigest: string };

const MAX_BASELINE_BYTES = 8 * 1024 * 1024;

function digest(finding: RawSecurityFinding): string {
  const snippet = finding.snippet.trim().replace(/\s+/gu, " ");
  return createHash("sha256")
    .update(`${finding.rule}\0${finding.file}\0${snippet}\0${finding.lineDigest}`)
    .digest("hex")
    .slice(0, 16);
}

/**
 * Adds fingerprints. Occurrences are numbered in file, line and rule order, so the same scan of the
 * same files always yields the same fingerprints whatever order the caller later sorts them in.
 */
export function fingerprintFindings(raw: readonly RawSecurityFinding[]): SecurityScanFinding[] {
  const ordered = [...raw].sort(
    (left, right) => left.file.localeCompare(right.file) || left.line - right.line || left.rule.localeCompare(right.rule),
  );
  const seen = new Map<string, number>();
  return ordered.map(({ lineDigest, ...finding }) => {
    const hash = digest({ ...finding, lineDigest });
    const occurrence = seen.get(hash) ?? 0;
    seen.set(hash, occurrence + 1);
    return { ...finding, fingerprint: `${hash}:${occurrence}` };
  });
}

export type BaselineRead =
  | { status: "compared"; path: string; file: SecurityBaselineFile }
  | { status: "missing"; path: string }
  | { status: "invalid"; path: string; message: string };

/**
 * The absolute baseline path, or an error message. A baseline stays inside the workspace and is
 * never a file that may contain secrets.
 */
export function resolveBaselinePath(context: ToolExecutionContext, inputPath: string, operation: "read" | "write"): string | { error: string } {
  const path = resolveWorkspacePath({
    inputPath: inputPath.trim(),
    operation,
    workingDirectory: context.workingDirectory,
    workspaceRoot: context.workspaceRoot,
  });
  const inside = relative(context.workspaceRoot, path);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return { error: `The baseline must be a file inside the workspace (${inputPath}).` };
  }
  if (isSecretFilePath(path)) return { error: `The baseline cannot be a file that may contain secrets (${inputPath}).` };
  return path;
}

export async function readBaseline(context: ToolExecutionContext, path: string, shown: string): Promise<BaselineRead> {
  let content: string;
  try {
    const read = await context.fileSystemPort!.readTextFile(
      { path, maxBytes: MAX_BASELINE_BYTES, trace: toolTrace(context) },
      { signal: context.abortSignal },
    );
    if (read.truncated) return { status: "invalid", path: shown, message: "The baseline file is larger than 8 MiB." };
    content = read.content;
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "not_found") return { status: "missing", path: shown };
    return { status: "invalid", path: shown, message: `The baseline file could not be read (${error instanceof Error ? error.message : String(error)}).` };
  }
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return { status: "invalid", path: shown, message: "The baseline file is not valid JSON." };
  }
  const parsed = SecurityBaselineFileSchema.safeParse(json);
  if (!parsed.success) {
    return { status: "invalid", path: shown, message: `The baseline file is not a version 1 security baseline (${parsed.error.issues[0]?.message ?? "invalid"}).` };
  }
  return { status: "compared", path: shown, file: parsed.data };
}

export interface BaselineComparison {
  newFindings: SecurityScanFinding[];
  known: number;
  dismissed: number;
  /** Of `dismissed`, the entries the user recorded as false positives. */
  falsePositive: number;
  resolved: number;
}

export function compareToBaseline(findings: readonly SecurityScanFinding[], baseline: SecurityBaselineFile): BaselineComparison {
  const entries = new Map(baseline.findings.map((entry) => [entry.fingerprint, entry]));
  const seen = new Set<string>();
  const newFindings: SecurityScanFinding[] = [];
  let known = 0;
  let dismissed = 0;
  let falsePositive = 0;
  for (const finding of findings) {
    const entry = entries.get(finding.fingerprint);
    if (!entry) {
      newFindings.push(finding);
      continue;
    }
    seen.add(finding.fingerprint);
    if (entry.status === "dismissed") {
      dismissed += 1;
      if (entry.reason === "false_positive") falsePositive += 1;
    } else known += 1;
  }
  return { newFindings, known, dismissed, falsePositive, resolved: entries.size - seen.size };
}

export interface BaselineMerge {
  file: SecurityBaselineFile;
  added: number;
  kept: number;
  dismissed: number;
  dropped: number;
}

/**
 * The new baseline for the current findings. Existing entries keep their status and note, new ones
 * are accepted, `dismiss` marks entries dismissed, and entries no longer found are dropped unless
 * dismissed. An unknown fingerprint in `dismiss` is an error, never a silent no-op.
 */
export function mergeBaseline(
  existing: SecurityBaselineFile | undefined,
  findings: readonly SecurityScanFinding[],
  dismiss: readonly string[],
  note: string | undefined,
  falsePositive: readonly string[] = [],
): BaselineMerge | { error: string } {
  const previous = new Map((existing?.findings ?? []).map((entry) => [entry.fingerprint, entry]));
  const current = new Map<string, SecurityBaselineEntry>();
  let added = 0;
  let kept = 0;
  for (const finding of findings) {
    if (current.has(finding.fingerprint)) continue;
    const before = previous.get(finding.fingerprint);
    if (before) kept += 1;
    else added += 1;
    current.set(finding.fingerprint, before ?? { fingerprint: finding.fingerprint, rule: finding.rule, file: finding.file, status: "accepted" });
  }
  let dropped = 0;
  for (const [fingerprint, entry] of previous) {
    if (current.has(fingerprint)) continue;
    if (entry.status === "dismissed") current.set(fingerprint, entry);
    else dropped += 1;
  }
  const unknown = [...dismiss, ...falsePositive].filter((fingerprint) => !current.has(fingerprint));
  if (unknown.length > 0) return { error: `Not a current finding or baseline entry: ${unknown.join(", ")}. Run security_scan to see fingerprints.` };
  for (const fingerprint of new Set(dismiss)) {
    const entry = current.get(fingerprint)!;
    current.set(fingerprint, { ...entry, status: "dismissed", ...(note ? { note } : {}) });
  }
  // False-positive feedback (row 1929): dismissed, and later scans count it as the user's feedback.
  for (const fingerprint of new Set(falsePositive)) {
    const entry = current.get(fingerprint)!;
    current.set(fingerprint, { ...entry, status: "dismissed", reason: "false_positive", ...(note ? { note } : {}) });
  }
  if (current.size > SECURITY_BASELINE_MAX_ENTRIES) {
    return { error: `The baseline would have ${current.size} entries; at most ${SECURITY_BASELINE_MAX_ENTRIES} are allowed. Narrow path.` };
  }
  const entries = [...current.values()].sort((left, right) => left.file.localeCompare(right.file) || left.fingerprint.localeCompare(right.fingerprint));
  return {
    file: { version: 1, findings: entries },
    added,
    kept,
    dismissed: entries.filter((entry) => entry.status === "dismissed").length,
    dropped,
  };
}
