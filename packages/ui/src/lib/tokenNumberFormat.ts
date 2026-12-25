/** Compact English quantities. Legacy locale arguments remain source-compatible. */
export function formatCompactTokenNumber(
  _legacyLocale: string,
  value: number,
  options: { maximumFractionDigits?: number } = {},
): string {
  if (!Number.isFinite(value)) return "";
  return new Intl.NumberFormat("en-US", {
    notation: Math.abs(value) >= 1_000 ? "compact" : "standard",
    maximumFractionDigits: options.maximumFractionDigits ?? 1,
    minimumFractionDigits: 0,
  }).format(value);
}

const KIBI = 1024;
const MEBI = 1024 * 1024;

/**
 * The single formatter for model context-window sizes in model and provider UI.
 *
 * Convention: context windows are powers of two, so K = 1024 and M = 1024 * 1024
 * (262144 -> "256K", 131072 -> "128K", 1048576 -> "1M"). Values below 1024 stay exact;
 * at most one decimal is shown and trailing ".0" is dropped. Usage counts (tokens spent)
 * are not context windows and keep the decimal `formatCompactTokenNumber`.
 */
export function formatContextWindowTokens(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens < 0) return "";
  if (tokens < KIBI) return String(Math.round(tokens));
  if (Math.round(tokens / KIBI) < KIBI) return `${Number((tokens / KIBI).toFixed(1))}K`;
  return `${Number((tokens / MEBI).toFixed(1))}M`;
}
