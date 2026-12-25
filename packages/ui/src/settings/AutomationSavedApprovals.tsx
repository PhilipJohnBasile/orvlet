// "Saved approvals" on the scheduled task details page (ledger row 1781; specs/scheduled-tasks.md,
// "Saved approvals"): the "Always allow in this project" rules that apply to this task's runs, each with
// Revoke. Rules belong to the project (specs/tool-approvals.md), so revoking one also ends it for the
// project's other tasks; the page says so.
import { useState } from "react";
import type { OrvletProjectPermissionRules } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { useProjectPermissionRules } from "@/hooks/useProjectPermissionRules.js";
import { describePermissionRule, removePermissionRule } from "@/settings/permissionRulesModel.js";

export function AutomationSavedApprovalsList({
  rules,
  busy,
  error,
  onRevoke,
}: {
  rules: OrvletProjectPermissionRules | null;
  busy: boolean;
  error: string | null;
  onRevoke: (index: number) => void;
}) {
  const allow = rules?.allow ?? [];
  return (
    <div data-testid="automation-saved-approvals" className="space-y-2">
      <p className="text-ui-base font-normal leading-5 text-foreground-subtle">Saved approvals</p>
      {rules === null ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="automation-saved-approvals-loading">
          {error ?? "Reading this project's saved approvals…"}
        </p>
      ) : allow.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle" data-testid="automation-saved-approvals-empty">
          No approvals are saved for this project. A run asks again for anything its mode does not allow.
        </p>
      ) : (
        <ul className="space-y-1">
          {allow.map((rule, index) => (
            <li key={`${rule.toolName}\u0000${rule.ruleContent ?? ""}`} className="flex items-center justify-between gap-2" data-testid="automation-saved-approval">
              <span className="min-w-0 truncate font-mono text-ui-sm text-foreground">{describePermissionRule(rule)}</span>
              <Button type="button" variant="outline" size="sm" disabled={busy} data-testid="automation-saved-approval-revoke" onClick={() => onRevoke(index)}>
                Revoke
              </Button>
            </li>
          ))}
        </ul>
      )}
      {rules !== null && error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
      <p className="text-ui-sm text-foreground-subtle">
        These are the project's "Always allow" approvals. They apply to every run of this task, and to the project's other tasks too.
      </p>
    </div>
  );
}

export function AutomationSavedApprovals({ workspacePath, workspaceIdentity }: { workspacePath: string; workspaceIdentity?: string }) {
  const state = useProjectPermissionRules({ workspacePath, workspaceIdentity: workspaceIdentity ?? null });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return (
    <AutomationSavedApprovalsList
      rules={state.rules}
      busy={busy}
      error={error ?? state.error}
      onRevoke={(index) => {
        if (!state.rules) return;
        setBusy(true);
        setError(null);
        void state.save(removePermissionRule(state.rules, "allow", index)).then((message) => {
          setError(message);
          setBusy(false);
        });
      }}
    />
  );
}
