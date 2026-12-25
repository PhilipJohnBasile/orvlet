import type { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";

/**
 * Accessible name of the composer context meter, for example
 * "Context used: 4.6% (9.2K of 200K tokens)". The meter itself is an icon, so the name carries the value.
 */
export function formatContextUsageAccessibleLabel({
  intl,
  locale,
  percent,
  size,
  used,
}: {
  intl: Pick<ReturnType<typeof useOrvletIntl>["intl"], "formatMessage">;
  locale: string;
  percent: number;
  size: number;
  used: number;
}): string {
  const clampedPercent = Number.isFinite(percent) ? Math.min(Math.max(percent, 0), 1) : 0;
  return intl.formatMessage(
    { id: "chat.contextUsage.accessibleLabel" },
    {
      percent: new Intl.NumberFormat(locale, {
        maximumFractionDigits: 1,
        style: "percent",
      }).format(clampedPercent),
      used: formatCompactTokenNumber(locale, used),
      total: formatCompactTokenNumber(locale, size, { maximumFractionDigits: 0 }),
    },
  );
}
