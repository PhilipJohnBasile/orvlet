import { cn } from "@/components/lib/utils.js";

/**
 * Kbd component (compatible with shadcn Kbd): each key is an independent chip with fixed height, minimum square width, and
 * flex centering, ensuring the visual size of single-symbol keys like ⌘/⇧ matches letter keys; font-sans avoids symbol
 * width differences caused by proportional fonts (data comes from platform-formatted labels, see shortcuts/label.ts).
 */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit min-w-5 select-none items-center justify-center gap-1 rounded-sm border border-border bg-surface px-1 font-sans text-ui-xs font-medium text-foreground-subtle",
        className,
      )}
      {...props}
    />
  );
}

/** Kbd combination container: lays out several key combinations in a row (gap-1), e.g. ⌘ + K. */
function KbdGroup({ className, ...props }: React.ComponentProps<"div">) {
  return (
    <div
      data-slot="kbd-group"
      className={cn("inline-flex items-center gap-1", className)}
      {...props}
    />
  );
}

export { Kbd, KbdGroup };
