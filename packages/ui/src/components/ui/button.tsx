import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";
import { Slot } from "radix-ui";

import { cn } from "../lib/utils.js";

// Large session window resize traces show that the base button's transition-all is where the bulk of the cost begins.
// Non-composited animations such as scrollbar-color/size increase main-thread style/layout pressure; buttons only require a color transition
// plus the composited press scale (`active:scale-[0.97]`, removed under reduced motion by styles.css).
const buttonVariants = cva(
  "group/button inline-flex shrink-0 items-center justify-center rounded-lg border border-transparent bg-clip-padding text-ui-base/relaxed whitespace-nowrap transition-[color,background-color,border-color,transform] select-none active:scale-[0.97] disabled:pointer-events-none aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:[background-color:color-mix(in_oklab,var(--color-primary)_88%,black)] focus-visible:outline-offset-2 disabled:border-card-border dark:disabled:border-input-border/45 disabled:bg-panel dark:disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:shadow-none disabled:opacity-100",
        // Outline buttons carry the quiet control-border perimeter: their label identifies them, so the edge need not
        // reach 3:1 (DESIGN.md "Controls"). Secondary buttons are a bg-secondary fill with no resting border.
        // Disabled buttons step down to a flat recessed surface (bg-panel + border-card-border + text-foreground-subtlest/68 in Light;
        // bg-panel + the input border at 45% + text-foreground-subtlest/72 in Dark/Dim) so they stay readable
        // and unmistakably recessed below enabled actions (DESIGN.md:452).
        outline:
          "border-control-border bg-card text-foreground shadow-2xs hover:border-control-border-hover hover:bg-control-hover hover:text-foreground aria-expanded:bg-control-hover aria-expanded:text-foreground dark:bg-card dark:shadow-none disabled:border-card-border dark:disabled:border-input-border/45 disabled:bg-panel dark:disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:shadow-none disabled:opacity-100",
        secondary:
          "border-transparent bg-secondary text-foreground hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground disabled:border-card-border dark:disabled:border-input-border/45 disabled:bg-panel dark:disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:shadow-none disabled:opacity-100",
        ghost:
          "text-foreground hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:opacity-100",
        // Quiet toolbar button: muted until hovered, for icon rows and repeated verbs.
        "ghost-muted":
          "text-foreground-subtle hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:opacity-100",
        destructive:
          "bg-destructive text-destructive-foreground hover:bg-destructive/90 aria-expanded:bg-destructive aria-expanded:text-destructive-foreground disabled:border-card-border dark:disabled:border-input-border/45 disabled:bg-panel dark:disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:opacity-100",
        warning:
          "bg-warning text-warning-foreground hover:bg-warning/90 aria-expanded:bg-warning aria-expanded:text-warning-foreground disabled:border-card-border dark:disabled:border-input-border/45 disabled:bg-panel dark:disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 disabled:opacity-100",
        // Selected option of a choice group: full brand edge (>= 3:1 WCAG 1.4.11) + subtle accent tint.
        selected:
          "border-brand bg-accent font-medium text-foreground hover:bg-accent aria-expanded:bg-accent disabled:text-foreground-subtlest dark:disabled:text-foreground-subtlest/72 disabled:opacity-100",
        link: "text-brand underline decoration-brand/60 underline-offset-4 hover:decoration-brand disabled:text-foreground-subtlest dark:disabled:text-foreground-subtlest/72 disabled:no-underline disabled:opacity-100",
      },
      size: {
        default:
          "h-7 gap-1.5 px-2.5 text-ui-base has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3.5",
        xs: "h-6 gap-1 rounded-md px-2 text-ui-sm has-data-[icon=inline-end]:pr-1.5 has-data-[icon=inline-start]:pl-1.5 [&_svg:not([class*='size-'])]:size-3",
        sm: "h-6 gap-1.5 rounded-md px-2.5 text-ui-sm has-data-[icon=inline-end]:pr-2 has-data-[icon=inline-start]:pl-2 [&_svg:not([class*='size-'])]:size-3",
        lg: "h-8 gap-1.5 rounded-lg px-3 text-ui-base has-data-[icon=inline-end]:pr-2.5 has-data-[icon=inline-start]:pl-2.5 [&_svg:not([class*='size-'])]:size-4",
        icon: "size-7 [&_svg:not([class*='size-'])]:size-4",
        "icon-xs": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-sm": "size-6 rounded-md [&_svg:not([class*='size-'])]:size-3",
        "icon-md": "size-7 rounded-lg [&_svg:not([class*='size-'])]:size-4",
        "icon-lg": "size-8 rounded-lg [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

function Button({
  className,
  variant = "default",
  size = "default",
  asChild = false,
  ...props
}: React.ComponentProps<"button"> &
  VariantProps<typeof buttonVariants> & {
    asChild?: boolean;
  }) {
  const Comp = asChild ? Slot.Root : "button";

  return (
    <Comp
      data-slot="button"
      data-variant={variant}
      data-size={size}
      className={cn(buttonVariants({ variant, size, className }))}
      {...props}
    />
  );
}

export { Button, buttonVariants };
