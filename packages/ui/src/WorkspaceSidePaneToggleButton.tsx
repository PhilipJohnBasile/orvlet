import { TID_SIDE_PANE_TOGGLE } from "@orvlet/shared";
import { PanelLeftClose, PanelLeftOpen, PanelRightClose, PanelRightOpen } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import type { SidePaneDock } from "@/lib/sidePaneRegionLayoutStore.js";

export function WorkspaceSidePaneToggleButton({
  isSidePaneOpen,
  dock,
  onToggleSidePane,
  shortcutLabel,
}: {
  isSidePaneOpen: boolean;
  dock: SidePaneDock;
  onToggleSidePane: () => void;
  shortcutLabel?: string;
}) {
  const { intl } = useOrvletIntl();
  const SidePaneToggleIcon =
    dock === "left"
      ? isSidePaneOpen
        ? PanelLeftClose
        : PanelLeftOpen
      : isSidePaneOpen
        ? PanelRightClose
        : PanelRightOpen;

  return (
    <ControlHintTooltip
      title={intl.formatMessage({ id: isSidePaneOpen ? "sidePane.collapse" : "sidePane.expand" })}
      side="bottom"
      // The toggle sits at the right end of its header: open the hint leftwards so it, and its
      // shortcut chip, stay inside the window.
      align="end"
      shortcut={shortcutLabel}
    >
      <Button
        type="button"
        variant="ghost"
        size="icon-md"
        data-testid={TID_SIDE_PANE_TOGGLE}
        className={cn(
          "h-7 w-7 px-0 text-foreground-subtle hover:bg-hover hover:text-foreground [app-region:no-drag]",
          isSidePaneOpen && "!bg-selected text-foreground",
        )}
        aria-label={intl.formatMessage({
          id: isSidePaneOpen ? "sidePane.collapse" : "sidePane.expand",
        })}
        onClick={() => {
          onToggleSidePane();
          restoreSidePaneToggleFocus();
        }}
      >
        <SidePaneToggleIcon className="size-4" />
      </Button>
    </ControlHintTooltip>
  );
}

/**
 * Expanding or collapsing the side pane moves this button between the header and the pane, so the
 * button that had focus unmounts and focus would fall to the page body. Once the layout settles,
 * focus the toggle in its new place unless the user already focused something else.
 */
function restoreSidePaneToggleFocus(): void {
  const focusToggle = () => {
    const active = document.activeElement;
    if (active && active !== document.body) return false;
    const toggle = [
      ...document.querySelectorAll<HTMLElement>(`[data-testid="${TID_SIDE_PANE_TOGGLE}"]`),
    ].find((element) => element.getClientRects().length > 0 && !element.closest("[aria-hidden='true']"));
    toggle?.focus({ preventScroll: true });
    return Boolean(toggle);
  };
  requestAnimationFrame(() => {
    if (focusToggle()) return;
    // The pane animates in; try once more after the transition.
    window.setTimeout(focusToggle, 300);
  });
}
