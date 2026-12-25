import { cn } from "@/components/lib/utils.js";

/** Model Editor is dedicated: the boundary only marks the cover, Hover/The focus is in the same bottom color, without changing the entire station control. */
export function modelEditorControlStyle(overridden: boolean, selected?: boolean) {
  return cn(
    "outline-none focus-visible:ring-0",
    overridden
      ? "border-primary/35 hover:border-primary/35 focus-visible:border-primary/35"
      : "border-border hover:border-border focus-visible:border-border",
    // light color selected and hover Originally the same 5%, After clicking, no changes are seen; only the subcutaneous color is enhanced, covering the boundary is unchanged.
    selected === true
      ? "bg-foreground/15 bg-clip-border hover:bg-foreground/20 focus-visible:bg-foreground/20"
      : selected === false
        ? "bg-transparent hover:bg-hover focus-visible:bg-hover"
        : "bg-input hover:bg-hover focus-visible:bg-hover",
  );
}
