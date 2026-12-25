// Session explorer of Settings -> Usage (specs/model-cost-and-budgets.md "Session explorer", row 2426):
// filtering and sorting of the range's per-chat rows. Everything is computed from the local snapshot.
import type { AppUsageSnapshot } from "@orvlet/shared";

export type UsageSessionRow = NonNullable<AppUsageSnapshot["topTasks"]>[number];
export type UsageSessionSort = "tokens" | "recent" | "errors";

export interface UsageSessionFilter {
  /** Matches the chat title or its folder, ignoring case. */
  query: string;
  errorsOnly: boolean;
  sort: UsageSessionSort;
}

export const DEFAULT_USAGE_SESSION_FILTER: UsageSessionFilter = { query: "", errorsOnly: false, sort: "tokens" };

export function filterUsageSessions(rows: readonly UsageSessionRow[], filter: UsageSessionFilter): UsageSessionRow[] {
  const query = filter.query.trim().toLowerCase();
  const kept = rows.filter((row) => {
    if (filter.errorsOnly && (row.errorCount ?? 0) === 0) return false;
    if (!query) return true;
    return row.title.toLowerCase().includes(query) || row.directory.toLowerCase().includes(query);
  });
  const key = (row: UsageSessionRow) =>
    filter.sort === "recent" ? row.lastActiveAt : filter.sort === "errors" ? (row.errorCount ?? 0) : row.totalTokens;
  return [...kept].sort((a, b) => key(b) - key(a) || b.lastActiveAt - a.lastActiveAt);
}

/** "12 min", "3 h 5 min" or "2 d 4 h": the span from the chat's first to its last request in the range. */
export function formatUsageSessionSpan(row: Pick<UsageSessionRow, "firstActiveAt" | "lastActiveAt">): string {
  if (row.firstActiveAt === undefined) return "—";
  const ms = Math.max(0, row.lastActiveAt - row.firstActiveAt);
  const minutes = Math.round(ms / 60_000);
  if (minutes < 1) return "under 1 min";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ${minutes % 60} min`;
  return `${Math.floor(hours / 24)} d ${hours % 24} h`;
}
