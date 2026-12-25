// Privacy filter shield of a turn (specs/privacy-filter.md, "Interface"): the number of values
// redacted before the turn's requests left this Mac, and a popover that lists them by category.
// A value is fetched from the task's agent only when the user clicks Show, and is kept only while
// the popover is open.
import { memo, useCallback, useState } from "react";
import { ShieldAlertIcon, ShieldCheckIcon } from "lucide-react";
import {
  PRIVACY_FILTER_CATEGORY_LABEL,
  countPrivacyFilterPlaceholders,
  privacyFilterPlaceholderCategory,
} from "@orvlet/shared/privacy-filter";
import type { TurnPrivacy } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover.js";
import { useOptionalServices } from "@/hooks/useServices.js";

export interface PrivacyRevealTarget {
  sessionId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

/** "3 values redacted before sending", per category counts for the popover. */
export function describeTurnPrivacy(privacy: TurnPrivacy | undefined): {
  total: number;
  label: string;
  categories: { label: string; count: number }[];
} | null {
  const placeholders = privacy?.placeholders ?? [];
  const categories = countPrivacyFilterPlaceholders(placeholders);
  const total = categories.reduce((sum, item) => sum + item.count, 0);
  if (total === 0) return null;
  return {
    total,
    label: `${total} ${total === 1 ? "value" : "values"} redacted before sending`,
    categories: categories.map((item) => ({
      label: PRIVACY_FILTER_CATEGORY_LABEL[item.category],
      count: item.count,
    })),
  };
}

type RevealState = { status: "loading" } | { status: "shown"; value: string } | { status: "gone" } | { status: "error"; message: string };

export const TurnPrivacyShield = memo(function TurnPrivacyShield({
  privacy,
  target,
  compactLabel,
}: {
  privacy: TurnPrivacy | undefined;
  target: PrivacyRevealTarget | null;
  /** Shown next to the shield instead of the number (the composer's "Privacy filter on"). */
  compactLabel?: string;
}) {
  const summary = describeTurnPrivacy(privacy);
  // The optional neural lane could not run: only the deterministic filter masked this turn
  // (specs/privacy-filter.md, "Neural detection"). Shown even when nothing was redacted.
  const neuralUnavailable = privacy?.neural?.status === "unavailable";
  const orvletAgentService = useOptionalServices()?.orvletAgentService;
  const [open, setOpen] = useState(false);
  const [revealed, setRevealed] = useState<Record<string, RevealState>>({});

  const onOpenChange = useCallback((next: boolean) => {
    setOpen(next);
    // Values live only while the popover is open.
    if (!next) setRevealed({});
  }, []);

  const reveal = useCallback(
    async (placeholder: string) => {
      if (!target || typeof orvletAgentService?.revealPrivacyFilterPlaceholder !== "function") {
        setRevealed((current) => ({ ...current, [placeholder]: { status: "gone" } }));
        return;
      }
      setRevealed((current) => ({ ...current, [placeholder]: { status: "loading" } }));
      try {
        const result = await orvletAgentService.revealPrivacyFilterPlaceholder({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          sessionId: target.sessionId,
          placeholder,
        });
        setRevealed((current) => ({
          ...current,
          [placeholder]: result.value === null ? { status: "gone" } : { status: "shown", value: result.value },
        }));
      } catch (error) {
        setRevealed((current) => ({
          ...current,
          [placeholder]: { status: "error", message: error instanceof Error ? error.message : String(error) },
        }));
      }
    },
    [orvletAgentService, target],
  );

  if (!summary && !compactLabel && !neuralUnavailable) return null;
  const placeholders = privacy?.placeholders ?? [];
  const triggerText = compactLabel ?? String(summary?.total ?? 0);
  const triggerLabel = [summary?.label ?? compactLabel ?? "Privacy filter", ...(neuralUnavailable ? ["local name detection did not run"] : [])].join("; ");
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={triggerLabel}
          title={triggerLabel}
          className="h-7 gap-1 px-1.5 text-ui-sm font-normal text-foreground-subtle"
          data-testid="privacy-filter-shield"
        >
          {neuralUnavailable ? <ShieldAlertIcon className="size-3.5 text-warning" /> : <ShieldCheckIcon className="size-3.5" />}
          <span className="tabular-nums">{triggerText}</span>
        </Button>
      </PopoverTrigger>
      <PopoverContent
        align="start"
        side="top"
        sideOffset={6}
        collisionPadding={16}
        onOpenAutoFocus={(event) => event.preventDefault()}
        style={{ maxHeight: "min(22rem, var(--radix-popover-content-available-height))" }}
        className="w-80 max-w-[calc(100vw-2rem)] gap-0 overflow-hidden border-popover-border p-0"
        data-testid="privacy-filter-popover"
      >
        <div className="shrink-0 border-b border-border px-3 py-2">
          <h3 className="text-ui-base font-medium text-foreground">Redacted before sending</h3>
          <p className="text-ui-caption text-foreground-subtle">
            {summary
              ? summary.categories.map((item) => `${item.label}: ${item.count}`).join(" · ")
              : "Nothing was redacted in the last turn."}
          </p>
          {neuralUnavailable ? (
            <p className="mt-1 text-ui-caption text-warning" data-testid="privacy-filter-neural-unavailable">
              Local name detection did not run{privacy?.neural?.reason ? ` (${privacy.neural.reason})` : ""}. Only the
              built-in detectors masked this turn; names, places and organizations may have been sent.
            </p>
          ) : privacy?.neural?.status === "ran" ? (
            <p className="mt-1 text-ui-caption text-foreground-subtle" data-testid="privacy-filter-neural-ran">
              The local name detector also checked this turn.
            </p>
          ) : null}
        </div>
        {placeholders.length > 0 ? (
          <ul className="min-h-0 overflow-y-auto py-1">
            {placeholders.map((placeholder) => {
              const category = privacyFilterPlaceholderCategory(placeholder);
              const state = revealed[placeholder];
              return (
                <li key={placeholder} className="flex items-center gap-2 px-3 py-1 text-ui-sm">
                  <code className="shrink-0 font-mono text-foreground">{placeholder}</code>
                  <span className="min-w-0 flex-1 truncate text-foreground-subtle" title={state?.status === "shown" ? state.value : undefined}>
                    {state?.status === "shown"
                      ? state.value
                      : state?.status === "gone"
                        ? "No longer available: the mapping is kept in memory only."
                        : state?.status === "error"
                          ? state.message
                          : category
                            ? PRIVACY_FILTER_CATEGORY_LABEL[category]
                            : ""}
                  </span>
                  {state?.status === "shown" || state?.status === "gone" ? null : (
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="h-6 px-1.5 text-ui-sm"
                      disabled={state?.status === "loading"}
                      data-testid="privacy-filter-reveal"
                      onClick={() => void reveal(placeholder)}
                    >
                      Show
                    </Button>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
      </PopoverContent>
    </Popover>
  );
});
