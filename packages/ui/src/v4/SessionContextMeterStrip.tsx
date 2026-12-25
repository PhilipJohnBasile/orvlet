import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { formatCompactTokenNumber } from "@/lib/tokenNumberFormat.js";
import { TID_SESSION_CONTEXT_METER_STRIP } from "@orvlet/shared";
import type { SessionUsageState } from "@orvlet/shared/orvlet-protocol-v4";

/**
 * The context meter of a read-only session pane (a subagent's own session, which has no composer):
 * the size of its latest request against its model window and, when automatic compaction is on, the
 * prompt size at which it compacts (its agent's own threshold, specs/agent-profiles.md).
 */
export function SessionContextMeterStrip({ usage }: { usage: SessionUsageState["contextWindow"] | undefined }) {
  const { intl, locale } = useOrvletIntl();
  if (!usage || !(usage.usedTokens > 0) || !(usage.maxTokens > 0)) return null;
  const percent = new Intl.NumberFormat(locale, { maximumFractionDigits: 1, style: "percent" }).format(
    Math.min(Math.max(usage.usedTokens / usage.maxTokens, 0), 1),
  );
  const meter = intl.formatMessage(
    { id: "chat.contextUsage.readOnlyMeter" },
    {
      used: formatCompactTokenNumber(locale, usage.usedTokens),
      total: formatCompactTokenNumber(locale, usage.maxTokens, { maximumFractionDigits: 0 }),
      percent,
    },
  );
  const threshold =
    usage.autoCompactThresholdTokens && usage.autoCompactThresholdTokens > 0
      ? intl.formatMessage(
          { id: "chat.contextUsage.readOnlyMeterThreshold" },
          { threshold: formatCompactTokenNumber(locale, usage.autoCompactThresholdTokens) },
        )
      : null;
  return (
    <div
      data-testid={TID_SESSION_CONTEXT_METER_STRIP}
      data-used-tokens={usage.usedTokens}
      data-max-tokens={usage.maxTokens}
      data-auto-compact-threshold-tokens={usage.autoCompactThresholdTokens ?? ""}
      role="status"
      className="shrink-0 border-t border-border px-4 py-1.5 font-mono text-ui-sm text-foreground-subtle"
    >
      {threshold ? `${meter} · ${threshold}` : meter}
    </div>
  );
}
