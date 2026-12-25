/**
 * Composer shell mode (specs/composer-shortcuts-row2698.md): a toggle that sends the next message as
 * a shell command. The text is prefixed with `!` at send time, so the existing composer rule (a
 * message starting with `!` runs the command, asks for approval and joins the output to the
 * conversation) does the work; this button only holds the mode.
 */
import { memo } from "react";
import { TerminalIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { cn } from "@/components/lib/utils.js";

function V4ComposerShellModeButtonImpl({
  active,
  disabled,
  onToggle,
}: {
  active: boolean;
  disabled?: boolean;
  onToggle: () => void;
}) {
  const label = active ? "Leave shell mode" : "Shell mode";
  return (
    <ControlHintTooltip title={label}>
      <Button
        type="button"
        variant={active ? "secondary" : "ghost"}
        size="icon-md"
        disabled={disabled}
        aria-label={label}
        aria-pressed={active}
        data-testid="v4-composer-shell-mode"
        data-shell-mode={active ? "on" : "off"}
        onClick={onToggle}
      >
        <TerminalIcon className={cn("size-4", active && "text-primary")} />
      </Button>
    </ControlHintTooltip>
  );
}

export const V4ComposerShellModeButton = memo(V4ComposerShellModeButtonImpl);
