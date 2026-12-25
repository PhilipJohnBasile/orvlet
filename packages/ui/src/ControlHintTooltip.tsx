import {
  cloneElement,
  isValidElement,
  useCallback,
  type ComponentProps,
  type ReactNode,
  type Ref,
} from "react";
import { cn } from "@/components/lib/utils.js";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip.js";
import { useSharedTooltip, withSharedTooltip } from "@/components/ui/shared-tooltip.js";
import { isAppleKeyboardPlatform } from "@/lib/keyboardShortcuts.js";

interface ControlHintTooltipProps {
  children: ReactNode;
  title: ReactNode;
  description?: string;
  shortcut?: string;
  standalone?: boolean;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
  disableHoverableContent?: boolean;
  side?: ComponentProps<typeof TooltipContent>["side"];
  align?: ComponentProps<typeof TooltipContent>["align"];
  sideOffset?: ComponentProps<typeof TooltipContent>["sideOffset"];
  className?: string;
  triggerClassName?: string;
  triggerRef?: Ref<HTMLElement>;
}

type TriggerChildProps = {
  className?: string;
  ref?: Ref<HTMLElement>;
};

const shortcutKbdBaseClassName =
  "rounded-md h-4 inline-flex items-center bg-tooltip-tag px-1.5 text-ui-xs font-medium text-tooltip-tag-foreground";

function setRef<T>(ref: Ref<T> | undefined, value: T | null) {
  if (!ref) {
    return;
  }
  if (typeof ref === "function") {
    ref(value);
    return;
  }
  ref.current = value;
}

export function ControlHintTooltip({
  children,
  title,
  description,
  shortcut,
  standalone = false,
  open,
  onOpenChange,
  disableHoverableContent,
  side = "top",
  align = "center",
  sideOffset = 2,
  className,
  triggerClassName,
  triggerRef,
}: ControlHintTooltipProps) {
  const useAppleShortcutFont = isAppleKeyboardPlatform();
  const shortcutFontClassName = useAppleShortcutFont ? "tracking-normal" : "font-mono";
  const shortcutFontStyle = useAppleShortcutFont
    ? {
        fontFamily:
          '-apple-system, BlinkMacSystemFont, "SF Pro Text", "SF Pro Display", "Helvetica Neue", sans-serif',
      }
    : undefined;
  const isTriggerElement = isValidElement<TriggerChildProps>(children);
  const childRef = isTriggerElement ? children.props.ref : undefined;
  // The asChild trigger of Radix Tooltip/Dropdown/Popper will have its ref synchronized when setState changes.
  // The callback ref identity must be stable here, or every render will trigger ref detach/attach and form a renewed cycle.
  const composedTriggerRef = useCallback(
    (value: HTMLElement | null) => {
      setRef(childRef, value);
      setRef(triggerRef, value);
    },
    [childRef, triggerRef],
  );
  const trigger = isTriggerElement ? (
    cloneElement(children, {
      // Previously, a span was added; when Radix Tooltip/Select/Popover combine multiple layers of asChild,
      // The event and ref will land on different DOM nodes and trigger a SlotClone render stack error. Here, directly match the real trigger.
      className: cn("shrink-0", children.props.className, triggerClassName),
      ref: composedTriggerRef,
    })
  ) : (
    <span
      ref={triggerRef as Ref<HTMLSpanElement>}
      className={cn("inline-flex shrink-0", triggerClassName)}
    >
      {children}
    </span>
  );

  const tooltipBody = (
    <>
      {description ? (
        <div className="flex w-full items-start justify-between gap-3">
          <span className="text-ui-sm font-medium leading-4 text-tooltip-foreground">
            {title}
          </span>
          {shortcut ? (
            <kbd
              data-slot="kbd"
              className={cn(shortcutKbdBaseClassName, shortcutFontClassName, "shrink-0")}
              style={shortcutFontStyle}
            >
              {shortcut}
            </kbd>
          ) : null}
        </div>
      ) : (
        // Previously, combining max-w-xs and nowrap at the same time caused long English text to be clipped at the border.
        // Short tips continue to be displayed according to the width of the content, allowing natural line breaks when they exceed the safe width of the viewport; visual line breaks are used for structured tips.
        <span className="text-ui-sm font-medium whitespace-pre-line break-words text-tooltip-foreground">
          {title}
        </span>
      )}
      {description ? (
        <span className="max-w-64 text-ui-sm/relaxed text-tooltip-foreground/80">
          {description}
        </span>
      ) : null}
      {!description && shortcut ? (
        <kbd
          data-slot="kbd"
          className={cn(shortcutKbdBaseClassName, shortcutFontClassName, "shrink-0")}
          style={shortcutFontStyle}
        >
          {shortcut}
        </kbd>
      ) : null}
    </>
  );

  const tooltipClassName = cn(
    description
      ? "max-w-72 flex-col items-start gap-1.5 px-3 py-2 text-left"
      : "max-w-[min(28rem,calc(100vw-1rem))] items-center gap-2 px-2.5 py-1 text-left has-data-[slot=kbd]:pr-1",
    className,
  );

  const sharedTooltip = useSharedTooltip({
    render: () => tooltipBody,
    contentKey: `${typeof title === "string" ? title : ""}|${description ?? ""}|${shortcut ?? ""}`,
    side,
    sideOffset,
    className: tooltipClassName,
  });

  if (!standalone && open === undefined && onOpenChange === undefined && sharedTooltip) {
    return withSharedTooltip(trigger, sharedTooltip);
  }

  // A large session would pay a lot of attention to ControlHintTooltip for every message move, created by one Provider.
  // sets the Radix upward text tree to the number of messages; sharing one Provider unified in Root.
  const tooltip = (
    <Tooltip
      open={open}
      onOpenChange={onOpenChange}
      disableHoverableContent={disableHoverableContent}
    >
      <TooltipTrigger asChild>{trigger}</TooltipTrigger>
      <TooltipContent
        align={align}
        side={side}
        sideOffset={sideOffset}
        className={tooltipClassName}
      >
        {tooltipBody}
      </TooltipContent>
    </Tooltip>
  );

  // A few components need to support rendering outside Root for SSR/unit tests; by wrapping them in a Provider as required,
  // Avoid reintegrating business-level Tooltip primitives; at the same time, do not create the following by repeating the regular tips in the list.
  return standalone ? <TooltipProvider>{tooltip}</TooltipProvider> : tooltip;
}
