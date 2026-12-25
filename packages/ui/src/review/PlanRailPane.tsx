import { memo, useState } from "react";
import { CheckCircle2Icon, ChevronDownIcon, ChevronRightIcon, CircleIcon, ListChecksIcon, PinIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";

export interface PlanRailStepItem {
  id: string;
  title: string;
  status: "pending" | "in_progress" | "completed";
}

export interface PlanRailPaneProps {
  steps: readonly PlanRailStepItem[];
  title?: string;
}

function PlanRailPaneImpl({ steps, title = "Active plan" }: PlanRailPaneProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [pinned, setPinned] = useState(true);

  if (steps.length === 0) return null;

  const completedCount = steps.filter((step) => step.status === "completed").length;

  return (
    <section
      aria-label={title}
      data-testid="plan-rail-pane"
      data-pinned={pinned ? "true" : "false"}
      className={cn(
        "border-b border-border bg-surface/65 px-3 py-2",
        pinned && "sticky top-0 z-10 backdrop-blur-sm",
      )}
    >
      <div className="flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={() => setCollapsed((prev) => !prev)}
          className="flex min-w-0 items-center gap-1.5 text-left text-ui-xs font-medium text-foreground hover:text-foreground"
        >
          {collapsed ? (
            <ChevronRightIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
          ) : (
            <ChevronDownIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
          )}
          <ListChecksIcon className="size-3.5 shrink-0 text-brand" aria-hidden="true" />
          <span className="truncate">{title}</span>
          <span className="shrink-0 font-mono text-ui-xs tabular-nums text-foreground-subtle">
            {completedCount}/{steps.length}
          </span>
        </button>
        <button
          type="button"
          aria-pressed={pinned}
          aria-label={pinned ? "Unpin plan rail" : "Pin plan rail"}
          title={pinned ? "Unpin plan rail" : "Pin plan rail"}
          onClick={() => setPinned((prev) => !prev)}
          className={cn(
            "inline-flex size-6 items-center justify-center rounded-md transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
            pinned
              ? "bg-surface-selected text-foreground"
              : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
          )}
        >
          <PinIcon className="size-3" aria-hidden="true" />
        </button>
      </div>
      {!collapsed ? (
        <ol className="mt-2 space-y-1">
          {steps.map((step) => (
            <li key={step.id} className="flex items-start gap-2 text-ui-xs">
              {step.status === "completed" ? (
                <CheckCircle2Icon className="mt-0.5 size-3.5 shrink-0 text-success" aria-hidden="true" />
              ) : (
                <CircleIcon
                  className={cn(
                    "mt-0.5 size-3.5 shrink-0",
                    step.status === "in_progress" ? "text-brand" : "text-foreground-subtlest",
                  )}
                  aria-hidden="true"
                />
              )}
              <span
                className={cn(
                  "min-w-0 flex-1 leading-snug",
                  step.status === "completed"
                    ? "text-foreground-subtle line-through"
                    : "text-foreground",
                )}
              >
                {step.title}
              </span>
            </li>
          ))}
        </ol>
      ) : null}
    </section>
  );
}

export const PlanRailPane = memo(PlanRailPaneImpl);
