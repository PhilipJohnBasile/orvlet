/**
 * If this hook fails: Allow or Block (specs/hooks.md, "Fail-closed hooks"; ledger row 1647). Shown
 * for the events whose hooks gate an action; project hooks always allow, which the hint says.
 */
import type { ReactNode } from "react";
import type { HookEvent, HookFailurePolicy } from "@orvlet/shared";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** Events whose hooks gate an action; only these can block when the hook fails. */
export const FAIL_CLOSED_HOOK_EVENTS: ReadonlySet<HookEvent> = new Set([
  "PreToolUse",
  "PermissionRequest",
  "UserPromptSubmit",
  "PreModelSwitch",
]);

export function HookFailurePolicyField({
  value,
  userScope,
  onChange,
}: {
  value: HookFailurePolicy;
  userScope: boolean;
  onChange: (value: HookFailurePolicy) => void;
}): ReactNode {
  const { intl } = useOrvletIntl();
  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <Label htmlFor="hook-on-failure" className="text-foreground-subtle">
        {intl.formatMessage({ id: "settings.hooks.onFailure" })}
      </Label>
      {userScope ? (
        <Select value={value} onValueChange={(next) => onChange(next as HookFailurePolicy)}>
          <SelectTrigger id="hook-on-failure" size="lg" className="w-full md:w-56" data-testid="hook-on-failure">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {(["allow", "block"] as const).map((policy) => (
              <SelectItem key={policy} value={policy}>
                {intl.formatMessage({ id: `settings.hooks.onFailure.${policy}` })}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      ) : null}
      <p className="text-ui-base text-foreground-subtlest">
        {intl.formatMessage({
          id: userScope ? "settings.hooks.onFailure.hint" : "settings.hooks.onFailure.projectHint",
        })}
      </p>
    </div>
  );
}
