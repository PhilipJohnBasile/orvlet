import type { IntlInstance } from "@/i18n/IntlProvider.js";

/**
 * Local usage statistics are read through an open project's agent host. With no open project the
 * service rejects with `no_active_workspace`; that is an expected empty state, not a failure.
 */
export function isUsageNoActiveWorkspaceError(error: string | null | undefined): boolean {
  return Boolean(error?.includes("no_active_workspace"));
}

export function formatUsageErrorMessage(intl: IntlInstance): string {
  // Usage is read from local session history only, so the copy must not point at the network,
  // an account, or provider credentials. The caller keeps the original error in the log.
  return intl.formatMessage({ id: "usage.error.stats.generic" });
}
