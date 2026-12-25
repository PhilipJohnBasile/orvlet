import { useMemo } from "react";
import { describeGrant, describeGrantSummary, ENVIRONMENT_SCOPES, resolveRequestedGrant, type EnvironmentScope } from "@orvlet/shared/peer-environments";
import { Checkbox } from "@/components/ui/checkbox.js";

/**
 * Permissions a new pairing gets (specs/peer-environments.md, "Scoped grants"). Choosing any scope
 * replaces the default; choosing none grants every permission, and the page says so.
 */
export function RemoteControlScopesPicker({
  selected,
  onChange,
  disabled,
}: {
  selected: readonly EnvironmentScope[];
  onChange: (next: EnvironmentScope[]) => void;
  disabled?: boolean;
}) {
  const grant = useMemo(() => (selected.length === 0 ? resolveRequestedGrant([]) : describeGrant(selected)), [selected]);
  return (
    <div className="space-y-3 px-4 py-3" data-testid="settings-remote-control-scopes">
      <div className="text-ui-base text-foreground-subtle" data-testid="settings-remote-control-scopes-summary">
        {describeGrantSummary(grant)}
        {grant.canActWithAnyPermission && !grant.grantsEverything
          ? " Task operate and terminal operate can start work that obtains any permission; a narrower client leaves both off."
          : ""}
      </div>
      <div className="grid gap-2 sm:grid-cols-2">
        {ENVIRONMENT_SCOPES.map((scope) => (
          <label key={scope} className="flex items-center gap-2 text-ui-base">
            <Checkbox
              checked={selected.includes(scope)}
              disabled={disabled}
              data-testid={`settings-remote-control-scope-${scope}`}
              onCheckedChange={(checked) =>
                onChange(
                  checked === true
                    ? ENVIRONMENT_SCOPES.filter((candidate) => candidate === scope || selected.includes(candidate))
                    : selected.filter((candidate) => candidate !== scope),
                )
              }
            />
            <span className="font-mono text-ui-sm">{scope}</span>
          </label>
        ))}
      </div>
    </div>
  );
}
