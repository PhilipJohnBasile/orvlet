// The task's subagent delegation mode (row 1787, specs/subagent-delegation-controls.md): off, only when asked, or proactive.
// The choice is sent as the v4 setSubagentDelegation command and applies from the task's next model request.
import { UsersIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

export type SubagentDelegationMode = "off" | "on_request" | "proactive";
const MODES: readonly SubagentDelegationMode[] = ["off", "on_request", "proactive"];

export function isSubagentDelegationMode(value: string): value is SubagentDelegationMode {
  return (MODES as readonly string[]).includes(value);
}

export function V4ComposerDelegationPicker({
  mode,
  disabled,
  onChange,
}: {
  /** The mode the snapshot reports; `proactive` is the default until one is reported. */
  mode: SubagentDelegationMode | undefined;
  disabled?: boolean;
  onChange: (mode: SubagentDelegationMode) => void;
}) {
  const { intl } = useOrvletIntl();
  const current = mode ?? "proactive";
  const label = (value: SubagentDelegationMode) => intl.formatMessage({ id: `delegation.picker.${value}` });
  const title = intl.formatMessage({ id: "delegation.picker.title" }, { mode: label(current) });
  return (
    <DropdownMenu>
      <ControlHintTooltip title={title}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={disabled}
            aria-label={title}
            data-testid="composer-delegation-picker"
            data-delegation={current}
            className="h-7 gap-1 px-1.5 text-ui-sm text-foreground-subtle"
          >
            <UsersIcon className={current === "off" ? "size-4" : "size-4 text-foreground"} aria-hidden="true" />
            <span className="hidden @md/composer:inline">{label(current)}</span>
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent align="end" className="w-64">
        <DropdownMenuLabel className="text-ui-sm font-normal text-foreground-subtle">
          {intl.formatMessage({ id: "delegation.picker.description" })}
        </DropdownMenuLabel>
        <DropdownMenuRadioGroup value={current} onValueChange={(value) => isSubagentDelegationMode(value) && onChange(value)}>
          {MODES.map((value) => (
            <DropdownMenuRadioItem key={value} value={value} data-testid={`composer-delegation-${value}`}>
              {label(value)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
