import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";

interface DesktopTopOverlayActionButtonProps {
  title: string;
  ariaLabel: string;
  children: ReactNode;
  shortcut?: string;
  disabled?: boolean;
  disabledReason?: string;
  onClick: () => void;
  onMouseEnter?: () => void;
  side?: ComponentProps<typeof ControlHintTooltip>["side"];
  buttonClassName?: string;
  testId?: string;
}

export function DesktopTopOverlayActionButton({
  title,
  ariaLabel,
  children,
  shortcut,
  disabled,
  disabledReason,
  onClick,
  onMouseEnter,
  side = "bottom",
  buttonClassName,
  testId,
}: DesktopTopOverlayActionButtonProps) {
  const keepFocusableForHint = Boolean(disabled && disabledReason);
  const button = (
    <Button
      type="button"
      variant="ghost"
      size="icon-md"
      // Because Button defaults to transition-all, when the window shrinks, the title bar button's size/position changes are also animated
      // The floating button only needs the hover color transition.
      className={cn(
        "[app-region:no-drag] transition-colors disabled:text-foreground-subtlest/75 dark:disabled:text-foreground-subtlest/72 disabled:opacity-100 aria-disabled:cursor-default aria-disabled:text-foreground-subtlest/75 dark:aria-disabled:text-foreground-subtlest/72 aria-disabled:opacity-100 aria-disabled:hover:bg-transparent aria-disabled:hover:text-foreground-subtlest/75 dark:aria-disabled:hover:text-foreground-subtlest/72 aria-disabled:active:scale-100",
        buttonClassName,
      )}
      data-testid={testId}
      aria-label={keepFocusableForHint ? `${ariaLabel}. ${disabledReason}` : ariaLabel}
      disabled={disabled && !keepFocusableForHint}
      aria-disabled={disabled ? true : undefined}
      aria-description={disabled ? disabledReason : undefined}
      // The floating new-task entry at the top reuses the business function with option provider parameters.
      // If it is passed directly to React's onClick, the MouseEvent will be treated as the provider argument and cloned incorrectly over IPC.
      // Uniformly discard DOM events and only invoke the action agreed upon by the component.
      onClick={(event) => {
        if (disabled) {
          event.preventDefault();
          return;
        }
        onClick();
      }}
      onMouseEnter={onMouseEnter}
    >
      {children}
    </Button>
  );
  // Each button has its own hint wrapper, which is the tooltip trigger (specs/sidebar-organization.md): the
  // wrapper keeps the hint for this button alone, also while it is disabled. Without it the trigger's
  // parent is the shared control cluster, so hovering that parent showed a neighbour's hint, not this one.
  // Focus events of the button bubble to the wrapper, so keyboard focus shows the hint too.
  return (
    <ControlHintTooltip
      title={title}
      description={disabled ? disabledReason : undefined}
      shortcut={shortcut}
      side={side}
      disableHoverableContent
    >
      <span className="inline-flex shrink-0 [app-region:no-drag]" data-top-control-hint="">
        {button}
      </span>
    </ControlHintTooltip>
  );
}
