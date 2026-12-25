import { AlertTriangle, Check, ChevronRight, Loader2 } from "lucide-react";
import type { OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  deriveDefaultMarketplaceStatuses,
  type DefaultMarketplaceStatus,
} from "@/settings/defaultMarketplaceStatus.js";

function StateIcon({ state }: { state: DefaultMarketplaceStatus["state"] }) {
  if (state === "fetching") {
    return <Loader2 className="size-3.5 shrink-0 animate-spin" aria-hidden="true" />;
  }
  if (state === "failed") {
    return <AlertTriangle className="size-3.5 shrink-0 text-warning" aria-hidden="true" />;
  }
  if (state === "ready") return <Check className="size-3.5 shrink-0" aria-hidden="true" />;
  return <span className="inline-block size-3.5 shrink-0" aria-hidden="true" />;
}

export function useDefaultMarketplaceStateText() {
  const { intl } = useOrvletIntl();
  return (status: DefaultMarketplaceStatus): string => {
    switch (status.state) {
      case "fetching":
        return intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.state.fetching" });
      case "ready":
        return intl.formatMessage(
          { id: "settings.plugins.defaultMarketplaces.state.ready" },
          { count: String(status.pluginCount) },
        );
      case "failed":
        return intl.formatMessage(
          { id: "settings.plugins.defaultMarketplaces.state.failed" },
          { reason: status.reason ?? "" },
        );
      case "offline":
        return intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.state.offline" });
      default:
        return intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.state.notLoaded" });
    }
  };
}

/**
 * The per-source status of the default marketplaces on the Plugin Marketplace page: fetching, ready,
 * failed with the reason, or not loaded (also while Work offline is on).
 */
export function DefaultMarketplaceStatusPanel({
  marketplaces,
  operationId,
  offline,
}: {
  marketplaces: OrvletPluginMarketplaceSummary[];
  operationId: string | null;
  offline: boolean;
}) {
  const { intl } = useOrvletIntl();
  const stateText = useDefaultMarketplaceStateText();
  const statuses = deriveDefaultMarketplaceStatuses({ marketplaces, operationId, offline });
  if (statuses.length === 0) return null;
  const ready = statuses.filter((status) => status.state === "ready").length;
  const shouldOpen = offline || statuses.some((status) => status.state === "failed");
  return (
    <details
      className="group border-b border-border/60 pb-2.5"
      data-testid="default-marketplace-status"
      data-offline={offline ? "true" : "false"}
      open={shouldOpen}
    >
      <summary className="flex cursor-pointer list-none items-center gap-1.5 text-ui-base font-medium text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight
          className="size-3.5 shrink-0 text-foreground-subtle transition-transform duration-150 group-open:rotate-90"
          aria-hidden="true"
        />
        <span>{intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.title" })}</span>
        <span
          className="ml-1 inline-flex items-center gap-1 text-ui-sm font-normal tabular-nums text-foreground-subtle"
          data-testid="default-marketplace-status-summary"
        >
          {statuses.some((status) => status.state === "fetching") ? (
            <Loader2 className="size-3 shrink-0 animate-spin" aria-hidden="true" />
          ) : null}
          {intl.formatMessage(
            { id: "settings.plugins.defaultMarketplaces.summary" },
            { ready: String(ready), total: String(statuses.length) },
          )}
        </span>
      </summary>
      <p className="mt-1.5 pl-5 text-ui-sm text-foreground-subtle">
        {intl.formatMessage({
          id: offline
            ? "settings.plugins.defaultMarketplaces.offlineNote"
            : "settings.plugins.defaultMarketplaces.note",
        })}
      </p>
      <ul className="mt-1.5 space-y-1 pl-5">
        {statuses.map((status) => (
          <li
            key={status.id}
            className="flex min-w-0 items-center gap-2 text-ui-sm"
            data-testid="default-marketplace-status-row"
            data-marketplace-id={status.id}
            data-state={status.state}
          >
            <StateIcon state={status.state} />
            <span className="shrink-0 font-mono text-foreground">{status.name}</span>
            <span className="min-w-0 truncate text-foreground-subtle" title={status.reason}>
              {stateText(status)}
            </span>
          </li>
        ))}
      </ul>
    </details>
  );
}
