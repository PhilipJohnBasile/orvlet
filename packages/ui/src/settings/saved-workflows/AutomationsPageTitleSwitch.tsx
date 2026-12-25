import { useCallback, type KeyboardEvent, type ReactNode } from "react";
import { TID_AUTOMATIONS_PAGE_TAB, testId } from "@orvlet/shared";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** Two top labels on the automated page. */
export type AutomationsPageTab = "automation" | "workflow";

const AUTOMATIONS_PAGE_TABS: readonly AutomationsPageTab[] = ["automation", "workflow"];

/**
 * Title of the automations page. When the dynamic workflow tab is disabled,
 * the page has only one tab, "Automations", so the title reverts to the plain
 * h1 from before the "Workflows" label was introduced. With only one tablist,
 * the arrow keys do not change position.
 */
export function AutomationsPageTitle({
  workflowTabEnabled,
  value,
  onValueChange,
  description,
}: {
  workflowTabEnabled: boolean;
  value: AutomationsPageTab;
  onValueChange: (tab: AutomationsPageTab) => void;
  description?: ReactNode;
}) {
  if (!workflowTabEnabled) {
    return description ? <div className="space-y-1">{description}</div> : null;
  }
  return <AutomationsPageTitleSwitch value={value} onValueChange={onValueChange} description={description} />;
}

/**
 * The Schedules page header: description above the left-aligned flat tonal Scheduled tasks / Workflows
 * sub-view strip. The persistent window bar owns the destination h1 title (DESIGN.md "Shell and pages").
 */
export function AutomationsPageTitleSwitch({
  value,
  onValueChange,
  description,
}: {
  value: AutomationsPageTab;
  onValueChange: (tab: AutomationsPageTab) => void;
  description?: ReactNode;
}) {
  const { intl } = useOrvletIntl();
  const handleKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const index = AUTOMATIONS_PAGE_TABS.indexOf(value);
      const next =
        AUTOMATIONS_PAGE_TABS[
          (index + (event.key === "ArrowRight" ? 1 : -1) + AUTOMATIONS_PAGE_TABS.length) %
            AUTOMATIONS_PAGE_TABS.length
        ]!;
      onValueChange(next);
    },
    [onValueChange, value],
  );

  return (
    <div className="space-y-3">
      {description ? <div className="space-y-1">{description}</div> : null}
      <div
        role="tablist"
        aria-label={intl.formatMessage({ id: "automations.pageTab.ariaLabel" })}
        className="flex items-center gap-1"
        onKeyDown={handleKeyDown}
      >
        {AUTOMATIONS_PAGE_TABS.map((tab) => {
          const active = tab === value;
          return (
            <button
              key={tab}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={active ? 0 : -1}
              data-testid={testId(TID_AUTOMATIONS_PAGE_TAB, tab)}
              onClick={() => onValueChange(tab)}
              className={cn(
                "inline-flex h-7 items-center rounded-lg border px-2.5 text-ui-sm transition-colors",
                active
                  ? "border-border-hover bg-selected font-semibold text-foreground dark:bg-card-selected"
                  : "border-transparent font-normal text-foreground-subtle hover:bg-hover hover:text-foreground",
              )}
            >
              {intl.formatMessage({ id: `automations.pageTab.${tab}` })}
            </button>
          );
        })}
      </div>
    </div>
  );
}
