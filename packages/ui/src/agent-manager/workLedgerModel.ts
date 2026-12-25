// The work ledger view's pure text and ordering (specs/work-ledger.md): rows grouped by status with
// the easiest first, plus one sentence for the summary, the next claimable row, stale claims and
// holds. No React and no clock reads beyond the one passed in.
import type { WorkLedgerRow, WorkLedgerSnapshot, WorkLedgerStatus } from "@orvlet/shared/work-ledger";

export const WORK_LEDGER_STATUS_ORDER: readonly WorkLedgerStatus[] = ["Missing", "Partial", "Have"];
const SIZE_ORDER: Record<WorkLedgerRow["size"], number> = { S: 0, M: 1, L: 2 };

export function workLedgerSummaryText(snapshot: WorkLedgerSnapshot | null): string {
  if (!snapshot) return "Reading the ledger…";
  return `${snapshot.summary.Missing} Missing · ${snapshot.summary.Partial} Partial · ${snapshot.summary.Have} Have`;
}

export function workLedgerNextText(snapshot: WorkLedgerSnapshot | null): string {
  if (!snapshot) return "";
  if (!snapshot.next) return "Nothing is claimable right now.";
  return `Next easiest: #${snapshot.next.i} (${snapshot.next.size}) ${snapshot.next.requirement}`;
}

export function workLedgerGroups(snapshot: WorkLedgerSnapshot | null): Array<{ status: WorkLedgerStatus; rows: WorkLedgerRow[] }> {
  if (!snapshot) return [];
  return WORK_LEDGER_STATUS_ORDER.map((status) => ({
    status,
    rows: snapshot.rows
      .filter((row) => row.status === status)
      .sort((left, right) => SIZE_ORDER[left.size] - SIZE_ORDER[right.size] || left.i - right.i),
  }));
}

export function workLedgerRowMeta(row: WorkLedgerRow): string {
  const parts = [`#${row.i}`, row.size];
  if (row.claim) parts.push(`claimed by ${row.claim.by}`);
  if (row.hold) parts.push(`on hold: ${row.hold.reason}`);
  if (row.verdict?.realRun) parts.push(`real run ${row.verdict.realRun.kind} at ${row.verdict.realRun.receipt}`);
  else if (row.verdict) parts.push(`filed ${row.verdict.verdict}`);
  return parts.join(" · ");
}

export function workLedgerRowSecondary(row: WorkLedgerRow): string | null {
  if (row.verdict?.notes) return `Remaining: ${row.verdict.notes}`;
  if (row.verdict?.evidence) return row.verdict.evidence;
  if (row.notes) return row.notes;
  return null;
}

export function workLedgerClaimAgeText(claimedAt: number, now: number): string {
  const minutes = Math.max(0, Math.floor((now - claimedAt) / 60_000));
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

export function workLedgerStaleText(snapshot: WorkLedgerSnapshot | null, now: number): string | null {
  if (!snapshot || snapshot.staleClaims.length === 0) return null;
  const first = snapshot.staleClaims[0]!;
  const more = snapshot.staleClaims.length > 1 ? ` (+${snapshot.staleClaims.length - 1} more)` : "";
  return `Stale claim: #${first.i} held by ${first.by} for ${workLedgerClaimAgeText(first.at, now)}${more}. Release it or ask them for a verdict.`;
}

export function workLedgerHoldText(snapshot: WorkLedgerSnapshot | null): string | null {
  if (!snapshot || snapshot.holds.length === 0) return null;
  const first = snapshot.holds[0]!;
  const more = snapshot.holds.length > 1 ? ` (+${snapshot.holds.length - 1} more)` : "";
  return `On hold: #${first.i} — ${first.reason}${more}`;
}
