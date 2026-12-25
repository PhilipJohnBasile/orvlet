import { SkeletonLines } from "@/components/ui/skeleton.js";
import type { ReactNode } from "react";

// One hairline under the list's header row, like the first row of a filled list; an empty or loading list does
// not close with a second line, so it never stacks against the next section's divider (DESIGN.md "Page shell").
const CONTAINER_CLASS_NAME =
  "border-t border-border bg-transparent px-4 py-8 text-center";

/** A list region that is loading: a sized skeleton that appears only after a short grace (specs/loading-skeleton.md). */
export function PluginLoadingState({ label }: { label: string }) {
  return <SkeletonLines widths={[70, 55, 80, 60]} label={label} className="border-t border-border px-4 py-6" />;
}

export function PluginSearchEmptyState({ label }: { label: string }) {
  return (
    <div className={`${CONTAINER_CLASS_NAME} text-ui-base text-foreground-subtle`}>{label}</div>
  );
}

export function PluginInstallEmptyState({
  actions,
  description,
  title,
}: {
  /** Omit when the section header already offers the same actions. */
  actions?: ReactNode;
  description: string;
  title: string;
}) {
  return (
    <div className={`flex flex-col items-center justify-center gap-3 ${CONTAINER_CLASS_NAME}`}>
      <div className="space-y-1">
        <div className="text-ui-base font-medium text-foreground">{title}</div>
        <div className="text-ui-sm text-foreground-subtle">{description}</div>
      </div>
      {actions ? (
        <div className="flex flex-wrap items-center justify-center gap-2">{actions}</div>
      ) : null}
    </div>
  );
}
