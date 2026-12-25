// The composer's Account menu (specs/provider-account-switcher.md, "Per-task account"): a saved task
// can use one of its provider's accounts instead of the active one. Only names and hints are shown;
// the Host stores the account id with the task and resolves the key for each request.
import { UserRound } from "lucide-react";
import { useState } from "react";
import type { TaskProviderAccountView } from "@orvlet/shared";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useTaskProviderAccount } from "@/hooks/useTaskProviderAccount.js";

const ACTIVE_VALUE = "active";
const DESCRIPTION =
  "Choose which of this provider's accounts this task uses. Switching the active account in Settings does not change a task that has its own account.";

/** Shown when the provider has at least two accounts, or when the task still names an account. */
export function shouldShowTaskAccountMenu(view: TaskProviderAccountView | null): boolean {
  return Boolean(view && (view.accounts.length >= 2 || view.taskAccountId !== null || view.policyAccount));
}

export function TaskProviderAccountMenu({
  view,
  disabled,
  onAccountChange,
}: {
  view: TaskProviderAccountView;
  disabled: boolean;
  onAccountChange: (accountId: string | null) => void;
}) {
  const active = view.accounts.find((entry) => entry.id === view.activeAccountId);
  // Row 3073: the account the quota policy started this task on, when the user pinned none.
  const policy = view.taskAccountId === null && view.policyAccount ? view.accounts.find((entry) => entry.id === view.policyAccount?.accountId) : undefined;
  const taskAccountMissing =
    view.taskAccountId !== null && !view.accounts.some((entry) => entry.id === view.taskAccountId);
  return (
    <Select
      value={view.taskAccountId ?? (policy ? `policy:${policy.id}` : ACTIVE_VALUE)}
      onValueChange={(value) => {
        if (value.startsWith("policy:")) return;
        onAccountChange(value === ACTIVE_VALUE ? null : value);
      }}
      disabled={disabled}
    >
      <SelectTrigger
        size="sm"
        className="h-7 w-auto max-w-[12rem] gap-1 rounded-lg px-2 text-ui-sm"
        aria-label="Account for this task"
        title={DESCRIPTION}
        data-testid="v4-composer-task-account"
      >
        <UserRound className="size-3.5 shrink-0" aria-hidden="true" />
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        <p className="max-w-64 px-2 py-1.5 text-ui-xs text-muted-foreground">{DESCRIPTION}</p>
        {policy ? (
          <SelectItem value={`policy:${policy.id}`} title={view.policyAccount?.reason} data-testid="v4-composer-task-account-policy">
            {`${policy.name} (most quota)`}
          </SelectItem>
        ) : null}
        <SelectItem value={ACTIVE_VALUE}>
          {active ? `Active account (${active.name})` : "Active account"}
        </SelectItem>
        {view.accounts.map((entry) => (
          <SelectItem key={entry.id} value={entry.id}>
            {entry.hint ? `${entry.name} ${entry.hint.replace("…", "••••")}` : entry.name}
          </SelectItem>
        ))}
        {taskAccountMissing && view.taskAccountId ? (
          <SelectItem value={view.taskAccountId} disabled>
            Removed account
          </SelectItem>
        ) : null}
      </SelectContent>
    </Select>
  );
}

export function V4ComposerAccountPicker({
  workspacePath,
  workspaceIdentity,
  taskId,
  providerId,
  refreshKey,
  disabled,
}: {
  workspacePath: string;
  workspaceIdentity?: string;
  taskId: string;
  providerId: string;
  refreshKey?: unknown;
  disabled: boolean;
}) {
  const { view, setAccount } = useTaskProviderAccount(
    { taskId, workspacePath, ...(workspaceIdentity ? { workspaceIdentity } : {}), providerId },
    refreshKey,
  );
  const [saving, setSaving] = useState(false);
  if (!view || !shouldShowTaskAccountMenu(view)) return null;
  return (
    <TaskProviderAccountMenu
      view={view}
      disabled={disabled || saving}
      onAccountChange={(accountId) => {
        setSaving(true);
        setAccount(accountId)
          .catch(() => toast("The account could not be changed.", { variant: "warning" }))
          .finally(() => setSaving(false));
      }}
    />
  );
}
