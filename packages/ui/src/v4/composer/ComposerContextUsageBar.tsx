// Hairline context-window meter anchored to the composer with breakdown popover and 1-click compaction (Wave 11D #15).
import { memo } from "react";
import { ChevronDownIcon, CloudIcon, CpuIcon, Minimize2Icon, WrenchIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import {
  computeComposerContextBreakdown,
  computeComposerContextUsage,
  formatCompactTokenCount,
  type ComposerContextUsageInput,
} from "@/v4/composer/composerContextUsageModel.js";

export interface ComposerContextUsageBarProps {
  usage: ComposerContextUsageInput | null | undefined;
  disabled?: boolean;
  /** When true, renders flush inside the composer card footer beneath a hairline divider. */
  embedded?: boolean;
  /** When true, renders compactly inline inside the composer toolbar row for normal headroom only. */
  inline?: boolean;
  /** When true, renders only when context headroom is elevated (amber/critical). */
  elevatedOnly?: boolean;
  onCompact?: () => void;
  largerWindowLabel?: string;
  largerWindowTitle?: string;
  largerWindowIsLocal?: boolean;
  onSwitchToLargerWindow?: () => void;
  allToolsWithheld?: boolean;
  onToggleWithholdAllTools?: () => void;
  inlinePccOptInLabel?: string;
  inlinePccOptInBusy?: boolean;
  onEnableInlinePcc?: () => void;
}

function ComposerContextUsageBarImpl({
  usage,
  disabled = false,
  embedded = false,
  inline = false,
  elevatedOnly = false,
  onCompact,
  largerWindowLabel,
  largerWindowTitle,
  largerWindowIsLocal = false,
  onSwitchToLargerWindow,
  allToolsWithheld = false,
  onToggleWithholdAllTools,
  inlinePccOptInLabel,
  inlinePccOptInBusy = false,
  onEnableInlinePcc,
}: ComposerContextUsageBarProps) {
  const model = computeComposerContextUsage(usage);
  if (!model) return null;
  const breakdown = computeComposerContextBreakdown(usage);
  const hasToolRow = breakdown?.rows.some((row) => row.id === "tools" && row.tokens > 0) ?? false;
  const showToolRescue = Boolean(onToggleWithholdAllTools && (hasToolRow || allToolsWithheld));
  const showPopoverActions = Boolean(
    showToolRescue ||
      (onSwitchToLargerWindow && largerWindowLabel) ||
      (onEnableInlinePcc && inlinePccOptInLabel),
  );
  const UpgradeIcon = largerWindowIsLocal ? CpuIcon : CloudIcon;

  const fillClass =
    model.tone === "critical"
      ? "bg-destructive"
      : model.tone === "amber"
        ? "bg-warning"
        : "bg-foreground-subtle";

  const textClass =
    model.tone === "critical"
      ? "text-destructive"
      : model.tone === "amber"
        ? "text-warning"
        : "text-foreground-subtle";

  const isElevated = model.tone === "amber" || model.tone === "critical";
  if (inline && isElevated) return null;
  if (elevatedOnly && !isElevated) return null;

  return (
    <div
      data-testid="composer-context-usage-bar"
      data-tone={model.tone}
      className={cn(
        inline
          ? "hidden shrink-0 items-center gap-1 @md/composer:inline-flex"
          : embedded
            ? "flex w-full items-center gap-2.5 border-t border-border/60 pt-1.5"
            : "mb-1.5 flex w-full items-center gap-2.5 px-4",
        !inline && !isElevated && "justify-end",
      )}
    >
      <div
        role="progressbar"
        aria-label="Context window usage"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={model.clampedPercent}
        className={cn(
          "h-1 overflow-hidden rounded-full bg-surface ring-1 ring-inset ring-input-border",
          inline ? "hidden shrink-0 @xl/composer:block @xl/composer:w-7" : isElevated ? "min-w-0 flex-1" : "w-12 shrink-0",
        )}
      >
        <div
          className={cn("h-full rounded-full transition-[width,background-color] duration-200", fillClass)}
          style={{ width: `${Math.max(4, model.clampedPercent)}%` }}
        />
      </div>
      <Popover>
        <PopoverTrigger asChild>
          <button
            type="button"
            data-testid="composer-context-breakdown-trigger"
            aria-label={`Inspect context window breakdown (${model.clampedPercent}% used, ${model.label})`}
            title={`Context ${model.clampedPercent}% used (${model.label}) — inspect per-turn token breakdown and headroom`}
            className={cn(
              "inline-flex shrink-0 cursor-pointer items-center gap-0.5 whitespace-nowrap tabular-nums transition-colors hover:bg-hover hover:text-foreground",
              inline
                ? "h-6 rounded-md px-0.5 text-ui-xs font-normal"
                : "-mx-1 rounded-sm px-0.5 text-ui-sm",
              textClass,
            )}
          >
            <span>{inline ? `Context ${model.clampedPercent}%` : `Context ${model.label}`}</span>
            {inline ? <ChevronDownIcon className="size-3 shrink-0 opacity-75" aria-hidden="true" /> : null}
          </button>
        </PopoverTrigger>
        {breakdown ? (
          <PopoverContent
            side="top"
            align="end"
            sideOffset={6}
            data-testid="composer-context-breakdown-popover"
            className="w-72 gap-2 border-[color:var(--color-popover-border)] bg-popover p-3 text-popover-foreground shadow-md"
          >
            <div className="flex items-baseline justify-between gap-2">
              <span className="text-ui-xs font-medium text-foreground">Context breakdown</span>
              <span className="text-ui-xs tabular-nums text-foreground-subtle">{model.label}</span>
            </div>
            {breakdown.rows.length > 0 ? (
              <>
                <div className="flex h-1.5 w-full overflow-hidden rounded-full bg-border/70">
                  {breakdown.rows.map((row) => (
                    <div
                      key={row.id}
                      style={{
                        width: `${Math.max(2, (row.tokens / breakdown.maxTokens) * 100)}%`,
                        backgroundColor: row.colorVar,
                      }}
                    />
                  ))}
                </div>
                <div className="flex flex-col gap-1">
                  {breakdown.rows.map((row) => (
                    <div key={row.id} className="flex items-center justify-between gap-2 text-ui-xs">
                      <span className="flex min-w-0 items-center gap-1.5 text-foreground-subtle">
                        <span
                          aria-hidden="true"
                          className="size-2 shrink-0 rounded-full"
                          style={{ backgroundColor: row.colorVar }}
                        />
                        <span className="truncate">{row.label}</span>
                      </span>
                      <span className="shrink-0 tabular-nums text-foreground">
                        {formatCompactTokenCount(row.tokens)} ({row.percentOfWindow}%)
                      </span>
                    </div>
                  ))}
                </div>
              </>
            ) : null}
            <div className="flex flex-col gap-1 border-t border-border/70 pt-2 text-ui-xs">
              <div className="flex items-center justify-between gap-2">
                <span className="text-foreground-subtle">Available headroom</span>
                <span className="tabular-nums text-foreground">
                  {formatCompactTokenCount(breakdown.headroomTokens)} ({breakdown.headroomPercent}%)
                </span>
              </div>
              {breakdown.autoCompactThresholdTokens !== null ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground-subtle">Auto-compact at</span>
                  <span className="tabular-nums text-foreground">
                    {formatCompactTokenCount(breakdown.autoCompactThresholdTokens)}
                    {breakdown.tokensUntilAutoCompact !== null
                      ? ` · ${formatCompactTokenCount(breakdown.tokensUntilAutoCompact)} left`
                      : ""}
                  </span>
                </div>
              ) : null}
              {breakdown.cacheReadTokens > 0 ? (
                <div className="flex items-center justify-between gap-2">
                  <span className="text-foreground-subtle">Prompt cache</span>
                  <span className="tabular-nums text-foreground">
                    {formatCompactTokenCount(breakdown.cacheReadTokens)} cached
                    {breakdown.cacheHitPercent !== null ? ` (${breakdown.cacheHitPercent}%)` : ""}
                  </span>
                </div>
              ) : null}
            </div>
            {showPopoverActions ? (
              <div className="-mx-1 flex flex-col gap-0.5 border-t border-border/70 pt-1.5">
                {showToolRescue ? (
                  <button
                    type="button"
                    disabled={disabled}
                    data-testid="composer-context-withhold-tools-button"
                    onClick={onToggleWithholdAllTools}
                    className={cn(
                      "inline-flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-ui-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-50",
                      allToolsWithheld
                        ? "bg-selected text-foreground hover:bg-selected"
                        : "text-foreground hover:bg-hover",
                    )}
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                      <WrenchIcon
                        className={cn(
                          "size-3.5 shrink-0",
                          allToolsWithheld ? "text-brand" : "text-foreground-subtle",
                        )}
                        aria-hidden="true"
                      />
                      <span className="truncate">{allToolsWithheld ? "Tools hidden next turn" : "Hide tools next turn"}</span>
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-ui-xs font-medium text-brand">
                      {allToolsWithheld ? "Restore" : "Save"}
                    </span>
                  </button>
                ) : null}
                {onSwitchToLargerWindow && largerWindowLabel ? (
                  <button
                    type="button"
                    disabled={disabled}
                    data-testid="composer-context-popover-larger-window-button"
                    title={largerWindowTitle ?? "Switch this conversation to a larger-context model"}
                    onClick={onSwitchToLargerWindow}
                    className="inline-flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-ui-xs font-medium text-foreground transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                      <UpgradeIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                      <span className="truncate">{largerWindowLabel}</span>
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-ui-xs font-medium text-brand">Switch</span>
                  </button>
                ) : null}
                {onEnableInlinePcc && inlinePccOptInLabel ? (
                  <button
                    type="button"
                    disabled={disabled || inlinePccOptInBusy}
                    data-testid="composer-context-enable-pcc-button"
                    onClick={onEnableInlinePcc}
                    className="inline-flex w-full cursor-pointer items-center justify-between gap-2 rounded-md px-2 py-1.5 text-ui-xs font-medium text-foreground transition-colors hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span className="inline-flex min-w-0 items-center gap-1.5 whitespace-nowrap">
                      <CloudIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
                      <span className="truncate">{inlinePccOptInBusy ? "Enabling PCC…" : inlinePccOptInLabel}</span>
                    </span>
                    <span className="shrink-0 whitespace-nowrap text-ui-xs font-medium text-brand">Opt in</span>
                  </button>
                ) : null}
              </div>
            ) : null}
          </PopoverContent>
        ) : null}
      </Popover>
      {onSwitchToLargerWindow && largerWindowLabel ? (
        <button
          type="button"
          disabled={disabled}
          data-testid="composer-context-larger-window-button"
          title={largerWindowTitle ?? "Switch this conversation to an enabled larger-context model"}
          onClick={onSwitchToLargerWindow}
          className="inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-border/80 bg-surface/70 px-1.5 text-ui-xs font-medium text-foreground-subtle transition-colors hover:bg-hover hover:text-foreground disabled:opacity-50"
        >
          <UpgradeIcon className="size-3" aria-hidden="true" />
          <span>{largerWindowLabel}</span>
        </button>
      ) : null}
      {onCompact && model.percent >= 50 ? (
        <button
          type="button"
          disabled={disabled}
          data-testid="composer-context-compact-button"
          onClick={onCompact}
          className={cn(
            "inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-ui-xs font-medium transition-colors disabled:opacity-50",
            model.shouldOfferCompact
              ? "border-warning/40 bg-warning/10 text-warning hover:bg-warning/15"
              : "border-border/80 bg-surface/70 text-foreground-subtle hover:bg-hover hover:text-foreground",
          )}
        >
          <Minimize2Icon className="size-3" aria-hidden="true" />
          <span>Compact</span>
        </button>
      ) : null}
    </div>
  );
}

export const ComposerContextUsageBar = memo(ComposerContextUsageBarImpl);
