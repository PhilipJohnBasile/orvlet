import { useState } from "react";
import { AlertTriangle, CheckCircle2, Loader2, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import type { OrvletPluginDiagnostic, OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { resolveMarketplaceDisplayName } from "@/settings/pluginSourceLabel.js";
import {
  deriveDefaultMarketplaceStatuses,
  type DefaultMarketplaceStatus,
} from "@/settings/defaultMarketplaceStatus.js";
import { useDefaultMarketplaceStateText } from "@/settings/DefaultMarketplaceStatusPanel.js";
import { SuggestedPluginSources } from "@/settings/SuggestedPluginSources.js";
import {
  isPublicStoreMarketplaceId,
  sortMarketplaceSources,
} from "@/settings/pluginStoreListing.js";

// The upstream default marketplace cannot be removed: startup would seed it again, causing confusion when a deleted entry returns.
function isRemovableMarketplace(marketplace: OrvletPluginMarketplaceSummary): boolean {
  return !isPublicStoreMarketplaceId(marketplace.id);
}

function resolveMarketplaceSourceTarget(marketplace: OrvletPluginMarketplaceSummary): string {
  const raw = marketplace.source as unknown;
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  if (raw && typeof raw === "object") {
    const candidate = raw as { path?: unknown; url?: unknown; repo?: unknown; source?: unknown };
    for (const value of [candidate.path, candidate.url, candidate.repo, candidate.source]) {
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
  return marketplace.id;
}

function PluginStoreSourceRefreshFailure({
  failure,
}: {
  failure: NonNullable<OrvletPluginMarketplaceSummary["refreshFailure"]>;
}) {
  const { intl } = useOrvletIntl();
  return (
    <div
      className="mt-1 flex min-w-0 items-start gap-1 text-ui-base text-destructive"
      data-testid="plugin-store-source-refresh-failure"
    >
      <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 break-words">
        {intl.formatMessage(
          { id: "settings.plugins.store.sources.refreshFailed" },
          { time: formatSourceTime(failure.failedAt) },
        )}
        {`: ${failure.message}`}
      </span>
    </div>
  );
}

/** Marketplace source management: lists registered sources with update/remove; the empty state offers "Add marketplace". */
export function PluginStoreSourcesDialog({
  open,
  onOpenChange,
  marketplaces,
  onAddMarketplace,
  onUpdateMarketplace,
  onRemoveMarketplace,
  onAddSuggestedMarketplace,
  addSuggestedError,
  operationId,
  offline = false,
  onRestoreDefaultMarketplaces,
  restoreDefaultsMessage,
  onValidateMarketplace,
  diagnostics = [],
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  marketplaces: OrvletPluginMarketplaceSummary[];
  /** Opens the explicit add-source flow; sources are only ever added by the user. */
  onAddMarketplace: () => void;
  onUpdateMarketplace: (marketplace: string) => void;
  onRemoveMarketplace: (marketplace: string) => void;
  /** Adds a suggested source; runs only when the user presses its Add button. */
  onAddSuggestedMarketplace: (source: string) => void;
  addSuggestedError?: string | null;
  operationId: string | null;
  /** Work offline is on: default catalogs are not loaded. */
  offline?: boolean;
  /** Registers the default marketplaces that are missing (no request is made). */
  onRestoreDefaultMarketplaces?: () => void;
  /** The outcome of the last restore, shown beside the button. */
  restoreDefaultsMessage?: string | null;
  /** Validates a plugin source or manifest path via `usePluginManagementStore.validateSource`. */
  onValidateMarketplace?: (source: string) => void | Promise<void>;
  /** Diagnostics returned from the last plugin/source validation. */
  diagnostics?: readonly OrvletPluginDiagnostic[];
}) {
  const { intl, locale } = useOrvletIntl();
  const stateText = useDefaultMarketplaceStateText();
  const [validateInput, setValidateInput] = useState("");
  const [lastValidatedSource, setLastValidatedSource] = useState<string | null>(null);
  const sortedMarketplaces = sortMarketplaceSources(marketplaces, locale);
  const defaultStatusById = new Map<string, DefaultMarketplaceStatus>(
    deriveDefaultMarketplaceStatuses({ marketplaces, operationId, offline }).map((status) => [
      status.id,
      status,
    ]),
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        className="w-[min(560px,calc(100vw-2rem))] max-w-none"
        data-testid="plugin-store-sources-dialog"
      >
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {intl.formatMessage({ id: "settings.plugins.store.sources.title" })}
        </DialogTitle>
        <div className="max-h-[min(640px,75vh)] space-y-4 overflow-y-auto">
          <div className="space-y-1">
            {sortedMarketplaces.length === 0 ? (
              <div className="flex flex-col items-start gap-3 px-1 py-2">
                <p className="text-ui-base text-foreground-subtle">
                  {intl.formatMessage({ id: "settings.plugins.store.sources.empty" })}
                </p>
                <Button
                  type="button"
                  variant="outline"
                  size="lg"
                  data-testid="plugin-store-sources-add"
                  onClick={onAddMarketplace}
                >
                  <Plus aria-hidden="true" data-icon="inline-start" />
                  {intl.formatMessage({ id: "settings.plugins.marketplaces.add" })}
                </Button>
              </div>
            ) : (
              sortedMarketplaces.map((marketplace) => {
                const updating = operationId === `marketplace:update:${marketplace.id}`;
                const removing = operationId === `marketplace:remove:${marketplace.id}`;
                const defaultStatus = defaultStatusById.get(marketplace.id);
                return (
                  <div
                    key={marketplace.id}
                    data-testid="plugin-store-source-row"
                    data-marketplace-id={marketplace.id}
                    className="flex items-center gap-3 rounded-lg px-2 py-2 transition-colors hover:bg-hover"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex min-w-0 items-center gap-1.5">
                        <span className="truncate text-ui-base font-medium text-foreground">
                          {resolveMarketplaceDisplayName(marketplace.id, [marketplace])}
                        </span>
                        {defaultStatus ? (
                          <span
                            className="shrink-0 rounded border border-border px-1 text-ui-sm text-foreground-subtle"
                            data-testid="plugin-store-source-default-badge"
                          >
                            {intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.badge" })}
                          </span>
                        ) : null}
                      </div>
                      {defaultStatus ? (
                        <div
                          className="mt-0.5 truncate text-ui-sm text-foreground-subtle"
                          data-testid="plugin-store-source-default-status"
                          data-state={defaultStatus.state}
                        >
                          {stateText(defaultStatus)}
                        </div>
                      ) : null}
                      <div className="mt-0.5 truncate text-ui-base text-foreground-subtle">
                        {intl.formatMessage(
                          { id: "settings.plugins.store.sources.pluginCount" },
                          { count: String(marketplace.pluginCount) },
                        )}
                        {marketplace.lastUpdated
                          ? ` · ${intl.formatMessage(
                              { id: "settings.plugins.store.sources.lastUpdated" },
                              { time: formatSourceTime(marketplace.lastUpdated) },
                            )}`
                          : ""}
                      </div>
                      {marketplace.refreshFailure ? (
                        <PluginStoreSourceRefreshFailure failure={marketplace.refreshFailure} />
                      ) : null}
                    </div>
                    {onValidateMarketplace ? (
                      <Button
                        type="button"
                        data-testid="plugin-store-source-validate"
                        data-marketplace-id={marketplace.id}
                        variant="ghost"
                        size="icon-lg"
                        aria-label={`Validate ${marketplace.id}`}
                        disabled={
                          operationId ===
                          `marketplace:validate:${resolveMarketplaceSourceTarget(marketplace)}`
                        }
                        onClick={() => {
                          const targetSource = resolveMarketplaceSourceTarget(marketplace);
                          setLastValidatedSource(targetSource);
                          void onValidateMarketplace(targetSource);
                        }}
                      >
                        <ShieldCheck
                          className={
                            operationId ===
                            `marketplace:validate:${resolveMarketplaceSourceTarget(marketplace)}`
                              ? "size-3.5 animate-pulse"
                              : "size-3.5"
                          }
                          aria-hidden="true"
                        />
                      </Button>
                    ) : null}
                    <Button
                      type="button"
                      data-testid="plugin-store-source-update"
                      data-marketplace-id={marketplace.id}
                      variant="ghost"
                      size="icon-lg"
                      aria-label={intl.formatMessage({
                        id: "settings.plugins.store.sources.update",
                      })}
                      disabled={updating}
                      onClick={() => onUpdateMarketplace(marketplace.id)}
                    >
                      <RefreshCw
                        className={updating ? "size-3.5 animate-spin" : "size-3.5"}
                        aria-hidden="true"
                      />
                    </Button>
                    {isRemovableMarketplace(marketplace) ? (
                      <Button
                        type="button"
                        data-testid="plugin-store-source-remove"
                        data-marketplace-id={marketplace.id}
                        variant="ghost"
                        size="icon-lg"
                        className="text-foreground-subtle hover:bg-destructive/10 hover:text-destructive"
                        aria-label={intl.formatMessage({
                          id: "settings.plugins.store.sources.remove",
                        })}
                        disabled={removing}
                        onClick={() => onRemoveMarketplace(marketplace.id)}
                      >
                        {removing ? (
                          <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
                        ) : (
                          <Trash2 className="size-3.5" aria-hidden="true" />
                        )}
                      </Button>
                    ) : null}
                  </div>
                );
              })
            )}
          </div>
          {onRestoreDefaultMarketplaces ? (
            <div className="flex items-center gap-3 px-1">
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="plugin-store-restore-default-marketplaces"
                disabled={operationId !== null}
                onClick={onRestoreDefaultMarketplaces}
              >
                <RotateCcw aria-hidden="true" data-icon="inline-start" />
                {intl.formatMessage({ id: "settings.plugins.defaultMarketplaces.restore" })}
              </Button>
              {restoreDefaultsMessage ? (
                <span
                  className="min-w-0 text-ui-sm text-foreground-subtle"
                  data-testid="plugin-store-restore-default-marketplaces-result"
                  role="status"
                >
                  {restoreDefaultsMessage}
                </span>
              ) : null}
            </div>
          ) : null}
          {onValidateMarketplace ? (
            <div className="space-y-2 rounded-lg border border-border bg-surface p-3" data-testid="plugin-store-validate-source-section">
              <div className="text-ui-sm font-medium text-foreground">Validate source or manifest</div>
              <div className="flex items-center gap-2">
                <Input
                  type="text"
                  value={validateInput}
                  onChange={(event) => setValidateInput(event.target.value)}
                  placeholder="Path, URL, or owner/repo to validate"
                  aria-label="Plugin source to validate"
                  data-testid="plugin-store-validate-source-input"
                />
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!validateInput.trim() || operationId !== null}
                  data-testid="plugin-store-validate-source-submit"
                  onClick={() => {
                    const trimmed = validateInput.trim();
                    if (!trimmed) return;
                    setLastValidatedSource(trimmed);
                    void onValidateMarketplace(trimmed);
                  }}
                >
                  <ShieldCheck className="size-3.5" aria-hidden="true" />
                  Validate
                </Button>
              </div>
              {lastValidatedSource && !operationId?.startsWith("marketplace:validate:") ? (
                <div
                  className="space-y-1 text-ui-xs"
                  data-testid="plugin-store-source-validation-results"
                  role="status"
                >
                  {diagnostics.length === 0 ? (
                    <p className="flex items-center gap-1.5 text-success">
                      <CheckCircle2 className="size-3.5 shrink-0" aria-hidden="true" />
                      {`Validated "${lastValidatedSource}": no issues found.`}
                    </p>
                  ) : (
                    <ul className="space-y-1">
                      {diagnostics.map((diag, idx) => (
                        <li
                          key={`${diag.code}-${idx}`}
                          className={diag.severity === "error" ? "text-destructive" : "text-warning"}
                        >
                          {`[${diag.severity}] ${diag.message}`}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              ) : null}
            </div>
          ) : null}
          <SuggestedPluginSources
            marketplaces={marketplaces}
            operationId={operationId}
            onAdd={onAddSuggestedMarketplace}
            error={addSuggestedError ?? null}
          />
        </div>
      </DialogContent>
    </Dialog>
  );
}

function formatSourceTime(value: string): string {
  const time = new Date(value);
  if (Number.isNaN(time.getTime())) return value;
  return time.toLocaleString();
}
