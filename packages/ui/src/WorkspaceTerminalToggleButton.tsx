import { TID_TERMINAL_TOGGLE } from "@orvlet/shared";
import { SquareTerminalIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { useShortcutCommandLabel } from "@/shortcuts/useShortcutBindings.js";
import { useIsOfficeMode } from "@/hooks/useInterfaceMode.js";

export function WorkspaceTerminalToggleButton({
  isTerminalOpen,
  onToggleTerminal,
  disabledReason,
  className,
  labelClassName,
  showLabel = false,
}: {
  isTerminalOpen: boolean;
  onToggleTerminal: () => void;
  disabledReason?: string;
  className?: string;
  /** Visible text beside the icon (wide headers); the label stays in the tooltip and aria-label either way. */
  showLabel?: boolean;
  labelClassName?: string;
}) {
  const { intl } = useOrvletIntl();
  const isOfficeMode = useIsOfficeMode();
  const label = intl.formatMessage({ id: "terminal.toggle" });
  // The displayed label comes from the shortcut-to-effect table; when the user changes the key, the tooltip follows the update
  const toggleTerminalShortcutLabel = useShortcutCommandLabel("toggleTerminal");

  if (isOfficeMode) return null;

  return (
    <ControlHintTooltip
      title={disabledReason ?? label}
      side="bottom"
      shortcut={toggleTerminalShortcutLabel}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        data-testid={TID_TERMINAL_TOGGLE}
        className={cn(
          "h-7 gap-1.5 text-foreground-subtle hover:bg-hover hover:text-foreground [app-region:no-drag]",
          showLabel ? "w-auto px-2" : "w-7 px-0",
          isTerminalOpen && "!bg-selected text-foreground",
          className,
        )}
        aria-label={label}
        aria-pressed={isTerminalOpen}
        disabled={Boolean(disabledReason)}
        onClick={() =>
          (onToggleTerminal)()
        }
      >
        <SquareTerminalIcon className="size-4" />
        {showLabel ? <span className={cn("text-ui-sm font-medium", labelClassName)}>Terminal</span> : null}
      </Button>
    </ControlHintTooltip>
  );
}
