"use client";

import * as React from "react";
import { Select as SelectPrimitive } from "radix-ui";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "../lib/utils.js";
import { useOverlayPortalContainer } from "./overlay-portal-container.js";
import { ChevronDownIcon, CheckIcon, ChevronUpIcon } from "lucide-react";

// when resizing a large session, Select trigger follows the base control's mass re-layout,
// transition-all would also animate setup / scrollbar-related properties; here it is limited to a color transition.
const selectTriggerVariants = cva(
  "flex min-w-0 max-w-full w-fit items-center justify-between gap-2 overflow-hidden border whitespace-nowrap transition-colors disabled:cursor-not-allowed disabled:border-border disabled:bg-panel disabled:text-foreground-subtlest/68 dark:disabled:text-foreground-subtlest/72 aria-invalid:border-destructive aria-invalid:ring-2 aria-invalid:ring-destructive/20 data-placeholder:text-foreground-subtlest *:data-[slot=select-value]:block *:data-[slot=select-value]:min-w-0 *:data-[slot=select-value]:flex-1 *:data-[slot=select-value]:truncate *:data-[slot=select-value]:text-left dark:aria-invalid:border-destructive/50 dark:aria-invalid:ring-destructive/40 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        input:
          "border-control-border bg-input text-foreground hover:border-control-border-hover focus-visible:bg-input-focused",
        default: "border-transparent bg-primary text-primary-foreground hover:bg-primary/80",
        outline:
          "border-control-border bg-transparent text-foreground hover:border-control-border-hover hover:bg-hover hover:text-foreground aria-expanded:bg-selected aria-expanded:text-foreground",
        secondary:
          "border-transparent bg-secondary text-foreground hover:bg-secondary/80 aria-expanded:bg-secondary aria-expanded:text-foreground",
        ghost:
          "border-transparent bg-transparent text-foreground hover:bg-hover hover:text-foreground aria-expanded:bg-hover aria-expanded:text-foreground",
        destructive:
          "border-transparent bg-destructive text-destructive-foreground hover:bg-destructive/90 focus-visible:border-destructive/40 aria-expanded:bg-destructive aria-expanded:text-destructive-foreground",
      },
      size: {
        xs: "h-6 rounded-md pl-2 pr-2 text-ui-base [&_svg:not([class*='size-'])]:size-2.5",
        sm: "h-6 rounded-md pl-2.5 pr-2 text-ui-base/relaxed [&_svg:not([class*='size-'])]:size-3",
        default:
          "h-7 rounded-lg pl-2.5 pr-2.5 text-ui-base/relaxed [&_svg:not([class*='size-'])]:size-3.5",
        lg: "h-8 rounded-lg pl-3 pr-2.5 text-ui-base [&_svg:not([class*='size-'])]:size-4",
      },
    },
    defaultVariants: {
      variant: "input",
      size: "default",
    },
  },
);

function Select({ ...props }: React.ComponentProps<typeof SelectPrimitive.Root>) {
  return <SelectPrimitive.Root data-slot="select" {...props} />;
}

function SelectGroup({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Group>) {
  return (
    <SelectPrimitive.Group
      data-slot="select-group"
      className={cn("flex flex-col gap-0.5 scroll-my-1 p-1", className)}
      {...props}
    />
  );
}

function SelectValue({ ...props }: React.ComponentProps<typeof SelectPrimitive.Value>) {
  return <SelectPrimitive.Value data-slot="select-value" {...props} />;
}

function SelectTrigger({
  className,
  variant = "input",
  size = "default",
  children,
  indicator,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Trigger> &
  VariantProps<typeof selectTriggerVariants> & {
    indicator?: React.ReactNode;
  }) {
  return (
    <SelectPrimitive.Trigger
      data-slot="select-trigger"
      data-variant={variant}
      data-size={size}
      className={cn(selectTriggerVariants({ variant, size }), className)}
      {...props}
    >
      {children}
      <SelectPrimitive.Icon asChild>
        {indicator ?? (
          <ChevronDownIcon className="pointer-events-none size-3.5 text-foreground-subtle" />
        )}
      </SelectPrimitive.Icon>
    </SelectPrimitive.Trigger>
  );
}

// Circular standard migration: the old menu followed xl/lg, unified to independent lg, internal options md; the submenu is recalculated.
function SelectContent({
  className,
  children,
  position: requestedPosition,
  align = "start",
  sideOffset = 4,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Content>) {
  const overlayContainer = useOverlayPortalContainer();
  // Anchored (popper) placement opens cleanly beneath its trigger without slicing across or
  // obscuring the trigger or adjacent toolbar controls (DESIGN.md, "Menus, Popovers, Dialogs").
  const position = requestedPosition ?? "popper";
  return (
    <SelectPrimitive.Portal container={overlayContainer}>
      <SelectPrimitive.Content
        data-slot="select-content"
        data-align-trigger={position === "item-aligned"}
        className={cn(
          // can be operated Select must be higher than z-50 tooltip, Avoid calls to cover the option.
          "relative z-[60] flex max-h-[min(var(--radix-select-content-available-height),40rem)] min-w-32 origin-(--radix-select-content-transform-origin) flex-col overflow-hidden glass-menu rounded-lg border p-0 text-foreground duration-100 data-[align-trigger=true]:animate-none data-[side=bottom]:slide-in-from-top-2 data-[side=left]:slide-in-from-right-2 data-[side=right]:slide-in-from-left-2 data-[side=top]:slide-in-from-bottom-2 data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 data-closed:animate-out data-closed:fade-out-0 data-closed:zoom-out-95 [app-region:no-drag]",
          className,
        )}
        position={position}
        align={align}
        sideOffset={sideOffset}
        {...props}
      >
        <SelectScrollUpButton />
        <SelectPrimitive.Viewport
          data-position={position}
          className={cn(
            // popper If the model is viewport Highly locked trigger the height,
            // This will result in the menu viewing area being pressed into a line and the option cannot be fully opened.
            // Here only retain the width of matching, delivered to the content container max-height Control of visible height.
            // Select Options are previously closely ranked; Options are actually carried out viewport The unified reserve 2px.
            "flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto p-1 scroll-py-1.5 [&:has(+[data-slot=select-scroll-down-button])]:pb-2 data-[position=popper]:w-full data-[position=popper]:min-w-(--radix-select-trigger-width)",
            position === "popper" && "",
          )}
        >
          {children}
        </SelectPrimitive.Viewport>
        <SelectScrollDownButton />
      </SelectPrimitive.Content>
    </SelectPrimitive.Portal>
  );
}

function SelectLabel({ className, ...props }: React.ComponentProps<typeof SelectPrimitive.Label>) {
  return (
    <SelectPrimitive.Label
      data-slot="select-label"
      className={cn("px-2.5 py-1 text-ui-xs font-medium text-foreground-subtle", className)}
      {...props}
    />
  );
}

type SelectItemProps = React.ComponentProps<typeof SelectPrimitive.Item> & {
  trailing?: React.ReactNode;
};

const SelectItem = React.forwardRef<React.ElementRef<typeof SelectPrimitive.Item>, SelectItemProps>(
  ({ className, children, trailing, ...props }, ref) => {
    return (
      <SelectPrimitive.Item
        ref={ref}
        data-slot="select-item"
        className={cn(
          "relative flex min-h-7 w-full cursor-default items-center gap-2 rounded-md py-1 pr-8 pl-2.5 text-ui-base/relaxed text-foreground outline-hidden select-none before:pointer-events-none before:absolute before:inset-y-1 before:left-0.5 before:w-0.5 before:rounded-full before:bg-brand before:opacity-0 data-[highlighted]:bg-selected data-[highlighted]:text-foreground data-[highlighted]:before:opacity-100 data-disabled:pointer-events-none data-disabled:text-foreground-subtlest data-disabled:opacity-100 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2",
          className,
        )}
        {...props}
      >
        {trailing ? (
          <span className="pointer-events-auto absolute right-2 flex items-center justify-center">
            {trailing}
          </span>
        ) : null}
        <span className="pointer-events-none absolute right-2 flex items-center justify-center">
          <SelectPrimitive.ItemIndicator>
            <CheckIcon className="pointer-events-none size-4 text-foreground-subtle" />
          </SelectPrimitive.ItemIndicator>
        </span>
        <SelectPrimitive.ItemText>{children}</SelectPrimitive.ItemText>
      </SelectPrimitive.Item>
    );
  },
);

SelectItem.displayName = "SelectItem";

function SelectSeparator({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.Separator>) {
  return (
    <SelectPrimitive.Separator
      data-slot="select-separator"
      className={cn("pointer-events-none my-1 h-px bg-border", className)}
      {...props}
    />
  );
}

function SelectScrollUpButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollUpButton>) {
  return (
    <SelectPrimitive.ScrollUpButton
      data-slot="select-scroll-up-button"
      className={cn(
        "z-10 flex shrink-0 cursor-default items-center justify-center border-b border-border/60 bg-menu py-1.5 text-foreground-subtle [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      <ChevronUpIcon />
    </SelectPrimitive.ScrollUpButton>
  );
}

function SelectScrollDownButton({
  className,
  ...props
}: React.ComponentProps<typeof SelectPrimitive.ScrollDownButton>) {
  return (
    <SelectPrimitive.ScrollDownButton
      data-slot="select-scroll-down-button"
      className={cn(
        "z-10 flex shrink-0 cursor-default items-center justify-center border-t border-border/60 bg-menu py-1.5 text-foreground-subtle [&_svg:not([class*='size-'])]:size-3.5",
        className,
      )}
      {...props}
    >
      <ChevronDownIcon />
    </SelectPrimitive.ScrollDownButton>
  );
}

/**
 * Radix Select reserves the empty string for "no selection" and refuses an item whose value is "".
 * Controls migrated from native `<select>` that offer an explicit empty choice ("None", "All", "Choose…")
 * map that choice through this sentinel so the stored value stays "" exactly as before.
 */
const SELECT_EMPTY_VALUE = "__orvlet-select-empty__";

function toSelectValue(value: string): string {
  return value === "" ? SELECT_EMPTY_VALUE : value;
}

function fromSelectValue(value: string): string {
  return value === SELECT_EMPTY_VALUE ? "" : value;
}

export {
  SELECT_EMPTY_VALUE,
  fromSelectValue,
  toSelectValue,
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectScrollDownButton,
  SelectScrollUpButton,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
  selectTriggerVariants,
};
