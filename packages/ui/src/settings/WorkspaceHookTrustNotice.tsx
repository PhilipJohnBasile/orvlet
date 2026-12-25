import type { Hook } from "@orvlet/shared";
import { CircleAlert } from "lucide-react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

/** and HooksList within Trust The button keeps the same judgment to avoid risk indications to form a second set of review status. */
export function requiresWorkspaceHookTrust(hook: Hook): boolean {
  return Boolean(hook.workspaceHook) && hook.workspaceHook?.trustState !== "trusted_persistent";
}

function hasWorkspaceHooksRequiringReview(hooks: readonly Hook[]): boolean {
  return hooks.some(requiresWorkspaceHookTrust);
}

export function shouldShowWorkspaceHookTrustNotice({
  hooks,
  loadedWorkspaceKey,
  rpcReady,
  targetWorkspaceKey,
}: {
  hooks: readonly Hook[];
  loadedWorkspaceKey: string | null;
  rpcReady: boolean;
  targetWorkspaceKey: string | null;
}): boolean {
  // hooksStore Examples, exchanges workspace The post-connection phase may still be retained
  // workspace of hooks. Only the present target Ready and quick key It is only allowed to show safety warnings,
  // Avoid taking A The risk is associated with the connection B.
  return (
    rpcReady &&
    targetWorkspaceKey !== null &&
    loadedWorkspaceKey === targetWorkspaceKey &&
    hasWorkspaceHooksRequiringReview(hooks)
  );
}

/** Show only the current scope The risk description; the audit, navigation and interacting interfaces are still responsible for the existing components. */
export function WorkspaceHookTrustNotice({ hooks }: { hooks: readonly Hook[] }) {
  const { intl } = useOrvletIntl();

  if (!hasWorkspaceHooksRequiringReview(hooks)) return null;

  return (
    <div
      role="note"
      data-testid="workspace-hook-trust-notice"
      className="flex w-full items-start gap-3 rounded-lg border border-warning/30 bg-warning/10 px-4 py-3 text-ui-base text-foreground"
    >
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0">{intl.formatMessage({ id: "settings.hooks.review.notice" })}</p>
    </div>
  );
}
