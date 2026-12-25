// Coverage gaps of the tamper-evident audit log (specs/audit-log.md, "Coverage and gaps";
// row 2589). Pure: the Settings → Insights activity log lists these next to the entries so a gap is
// visible instead of implied.
import type { AuditLogEntry } from "./audit-log.js";

export type AuditCoverageGapKind =
  | "unreadable"
  | "empty"
  | "unsigned-host"
  | "unsigned-entry"
  | "missing-entry"
  | "scope";

export interface AuditCoverageGap {
  kind: AuditCoverageGapKind;
  text: string;
  /** The sequence number the gap concerns, when it concerns one. */
  seq?: number;
}

const MAX_MISSING = 20;

/**
 * Gaps in one host's audit log: a log that could not be read, no entries, no signing key, unsigned
 * entries and missing sequence numbers (a deleted entry). The last entry is
 * always the documented scope limit: temporary chats and agents without a Host key are chained but
 * not signed, so the log is tamper-evident rather than a recording of everything.
 */
export function auditCoverageGaps(input: {
  entries: readonly AuditLogEntry[];
  keyId?: string;
  error?: string;
}): AuditCoverageGap[] {
  const gaps: AuditCoverageGap[] = [];
  if (input.error) gaps.push({ kind: "unreadable", text: `This host's audit log could not be read: ${input.error}` });
  const entries = [...input.entries].sort((left, right) => left.seq - right.seq);
  if (!input.error && entries.length === 0) {
    gaps.push({ kind: "empty", text: "No audit entries have been recorded on this host yet." });
  }
  if (!input.error && entries.length > 0 && !input.keyId) {
    gaps.push({
      kind: "unsigned-host",
      text: "This host has no signing key: entries are chained, so an edit or removal still shows, but they are not signed.",
    });
  }
  const unsigned = entries.filter((entry) => !entry.keyId || !entry.signature);
  if (unsigned.length > 0) {
    gaps.push({
      kind: "unsigned-entry",
      text: `${unsigned.length} ${unsigned.length === 1 ? "entry is" : "entries are"} unsigned (for example a run by the plain command line).`,
      seq: unsigned[0]!.seq,
    });
  }
  let previous: number | null = null;
  const missing: number[] = [];
  for (const entry of entries) {
    if (previous !== null && entry.seq > previous + 1) {
      for (let seq = previous + 1; seq < entry.seq && missing.length < MAX_MISSING; seq += 1) missing.push(seq);
    }
    previous = Math.max(previous ?? entry.seq, entry.seq);
  }
  if (missing.length > 0) {
    gaps.push({
      kind: "missing-entry",
      text: `Entry ${missing[0]}${missing.length > 1 ? ` and ${missing.length - 1} more` : ""} missing from the chain: deleted, or never written.`,
      seq: missing[0]!,
    });
  }
  gaps.push({
    kind: "scope",
    text: "Temporary chats are not audited, and a plain command line has no Host key, so its entries are unsigned.",
  });
  return gaps;
}
