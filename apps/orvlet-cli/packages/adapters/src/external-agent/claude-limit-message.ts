// A subscription or usage limit reported by an external Claude Code turn (row 3107, specs/external-agents.md): the notice names
// the limit the tool reports and when it resets, in the user's own time zone, instead of a generic failure. Claude Code words it
// either as free text ("5-hour limit reached ∙ resets 5pm (America/New_York)") or, in older versions, with a Unix time after a bar
// ("Claude AI usage limit reached|1767225600"). Free text is kept as the tool wrote it; the Unix time becomes a readable reset time.

const LIMIT_PATTERN = /limit|quota|resets?/iu;
const EPOCH_AFTER_BAR = /^(?<text>[^|]*?)\s*\|\s*(?<epoch>\d{10})\s*$/u;

export function isSubscriptionLimit(detail: string): boolean {
  return LIMIT_PATTERN.test(detail);
}

/** The reset time as the user reads it, for example "Jan 1, 12:00 AM UTC" (`timeZone` defaults to the machine's). */
export function formatResetTime(epochSeconds: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short", ...(timeZone ? { timeZone } : {}) }).format(new Date(epochSeconds * 1000));
}

/** The text shown for a limit: the tool's own words, with a Unix reset time turned into a readable "Resets <time>". */
export function describeClaudeLimit(detail: string, timeZone?: string): string {
  const match = EPOCH_AFTER_BAR.exec(detail.trim());
  if (!match?.groups) return detail;
  const text = (match.groups.text ?? "").trim().replace(/[.\s]+$/u, "");
  return `${text || "Usage limit reached"}. Resets ${formatResetTime(Number(match.groups.epoch), timeZone)}.`;
}
