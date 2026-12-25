// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Burn-rate pace badges and configurable usage history retention selector for Settings -> Usage (WS-2E).
 */
import {
  describeRateLimitWindow,
  type ProviderRateLimitWindow,
} from "@orvlet/shared/provider-rate-limits";
import {
  DEFAULT_USAGE_RETENTION_DAYS,
  USAGE_RETENTION_DAYS_OPTIONS,
  calculateWindowBurnRatePace,
  formatProjectedExhaustion,
  usageRetentionLabel,
  type UsageBurnRateStatus,
  type UsageRetentionDays,
} from "@orvlet/shared/usage-pace";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { cn } from "@/components/lib/utils.js";

export interface UsagePaceWindowItem {
  id: string;
  providerLabel: string;
  window: ProviderRateLimitWindow;
}

const PACE_BADGE_STYLES: Record<UsageBurnRateStatus, string> = {
  "on-pace": "border-border bg-background-alt text-success",
  ahead: "border-border bg-background-alt text-warning",
  "over-pace": "border-border bg-background-alt text-destructive",
};

export function UsagePaceAndRetentionBar({
  retention,
  onRetentionChange,
  rateLimitWindows = [],
  nowMs,
}: {
  retention?: UsageRetentionDays;
  onRetentionChange: (next: UsageRetentionDays) => void;
  rateLimitWindows?: readonly UsagePaceWindowItem[];
  nowMs?: number;
}) {
  const effectiveRetention = retention ?? DEFAULT_USAGE_RETENTION_DAYS;
  const paceItems = rateLimitWindows
    .map((item) => ({
      ...item,
      pace: calculateWindowBurnRatePace(item.window, nowMs),
    }))
    .filter((entry): entry is UsagePaceWindowItem & { pace: NonNullable<ReturnType<typeof calculateWindowBurnRatePace>> } => entry.pace !== null);

  return (
    <section
      className="flex flex-col gap-3 rounded-xl border border-border bg-surface p-3"
      data-testid="usage-pace-retention-bar"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            Burn-rate pace &amp; history retention
          </div>
          <p className="text-ui-xs text-foreground-subtle">
            Compare quota consumption against elapsed window time and control how long local usage history is kept.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="text-ui-sm text-foreground-subtle">Retention</span>
          <Select
            value={String(effectiveRetention)}
            onValueChange={(raw) =>
              onRetentionChange(raw === "unlimited" ? "unlimited" : (Number(raw) as UsageRetentionDays))
            }
          >
            <SelectTrigger
              aria-label="Usage history retention"
              className="w-36"
              data-testid="usage-retention-select"
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {USAGE_RETENTION_DAYS_OPTIONS.map((option) => (
                <SelectItem key={String(option)} value={String(option)}>
                  {usageRetentionLabel(option)}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      {paceItems.length > 0 ? (
        <div className="flex flex-wrap gap-2" data-testid="usage-burn-rate-badges">
          {paceItems.map(({ id, providerLabel, window, pace }) => (
            <div
              key={id}
              data-testid={`usage-pace-badge-${id}`}
              data-pace-status={pace.status}
              className="flex items-center gap-2 rounded-lg border border-border bg-card px-2.5 py-1.5"
            >
              <span className="text-ui-xs font-medium text-foreground">
                {providerLabel} · {describeRateLimitWindow(window.name)}
              </span>
              <span
                className={cn(
                  "rounded-full border px-2 py-0.5 text-ui-xs font-medium",
                  PACE_BADGE_STYLES[pace.status],
                )}
              >
                {pace.label}
              </span>
              <span className="font-mono text-ui-xs text-foreground-subtle">
                {pace.consumedPercent}% used / {pace.elapsedPercent}% elapsed
              </span>
              <span className="text-ui-xs text-foreground-subtlest">
                {formatProjectedExhaustion(pace, nowMs)}
              </span>
            </div>
          ))}
        </div>
      ) : null}
    </section>
  );
}
