import { formatModelDisplayName } from "@orvlet/shared";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangleIcon, InfoIcon, Loader2Icon, RefreshCwIcon, SearchIcon } from "lucide-react";
import type {
  DiscoveredModel,
  DiscoveredRuntimeKind,
  ProviderModelDiscoveryResponse,
} from "@orvlet/services";
import { Badge } from "@/components/ui/badge.js";
import { ModelServingBadges } from "./ModelServingBadges.js";
import { ModelCapabilityChips } from "@/components/ModelCapabilityChips.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import { useServices } from "@/hooks/useServices.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { formatContextWindowTokens } from "@/lib/tokenNumberFormat.js";

type DiscoveryState =
  | { readonly status: "loading" }
  | { readonly status: "failed"; readonly message: string }
  | { readonly status: "ready"; readonly result: Extract<ProviderModelDiscoveryResponse, { ok: true }> };

/** Preselect every new chat model when the list is short; long cloud catalogs start unselected. */
const PRESELECT_LIMIT = 12;

export function pluralKey(count: number): "none" | "one" | "other" {
  return count === 0 ? "none" : count === 1 ? "one" : "other";
}

/**
 * The configured window of an added model whose server now serves a smaller one, or undefined.
 * Selecting such a model applies the server's window (specs/provider-neutral-models.md).
 */
export function smallerServingWindow(
  model: DiscoveredModel,
  existingContextWindows: Readonly<Record<string, number>> | undefined,
): number | undefined {
  const configured = existingContextWindows?.[model.modelId];
  return model.kind === "chat" &&
    configured !== undefined &&
    model.contextWindow !== undefined &&
    model.contextWindow < configured
    ? configured
    : undefined;
}

export function ProviderModelDiscoveryDialog({
  providerId,
  providerName,
  open,
  onOpenChange,
  onAddModels,
}: {
  providerId: string;
  providerName?: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onAddModels: (runtime: DiscoveredRuntimeKind, models: readonly DiscoveredModel[]) => Promise<void>;
}) {
  const { intl } = useOrvletIntl();
  const { providerSettingsService } = useServices();
  const [state, setState] = useState<DiscoveryState>({ status: "loading" });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [query, setQuery] = useState("");
  const [adding, setAdding] = useState(false);
  const [addError, setAddError] = useState<string | null>(null);
  // This Mac's memory, read only for a provider served from this Mac ("Fits this Mac").
  const [memoryTotalBytes, setMemoryTotalBytes] = useState<number | undefined>(undefined);
  const requestRef = useRef(0);
  // The dialog is opened from a button without a Radix trigger; remember the opener so focus can
  // return to its replacement when adding models re-rendered it (specs/keyboard-navigation.md).
  const openerRef = useRef<HTMLElement | null>(null);
  if (open && openerRef.current === null && typeof document !== "undefined") {
    const active = document.activeElement;
    openerRef.current = active instanceof HTMLElement && active !== document.body ? active : null;
  }

  const load = useCallback(async () => {
    const request = ++requestRef.current;
    setState({ status: "loading" });
    setAddError(null);
    try {
      const response = await providerSettingsService.discoverModels(providerId);
      if (request !== requestRef.current) return;
      if (!response.ok) {
        setState({ status: "failed", message: response.error.message });
        return;
      }
      const existing = new Set(response.existingModelIds);
      const freshChat = response.models.filter((model) => model.kind === "chat" && !existing.has(model.modelId));
      const fresh = freshChat.length > 0 || response.runtime !== "wisp-fim" ? freshChat : response.models.filter((model) => model.kind === "completion" && !existing.has(model.modelId));
      // Added models whose server serves a smaller window are preselected for the update.
      const reasoning = new Set(response.existingReasoningRefreshable ?? []);
      const stale = response.models.filter(
        (model) =>
          smallerServingWindow(model, response.existingContextWindows) !== undefined || reasoning.has(model.modelId),
      );
      setSelected(
        new Set([
          ...(fresh.length <= PRESELECT_LIMIT ? fresh.map((model) => model.modelId) : []),
          ...stale.map((model) => model.modelId),
        ]),
      );
      setState({ status: "ready", result: response });
      if (response.loopbackEndpoint === true) {
        void providerSettingsService
          .getLocalMachineMemory()
          .then((memory) => {
            if (request === requestRef.current) setMemoryTotalBytes(memory.totalBytes);
          })
          .catch((memoryError: unknown) => logger.warn("[ProviderModelDiscoveryDialog] Reading memory failed", memoryError));
      } else {
        setMemoryTotalBytes(undefined);
      }
    } catch (error) {
      if (request !== requestRef.current) return;
      logger.error("[ProviderModelDiscoveryDialog] Model discovery failed", error);
      setState({ status: "failed", message: error instanceof Error ? error.message : String(error) });
    }
  }, [providerId, providerSettingsService]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    void load();
    return () => {
      requestRef.current += 1;
    };
  }, [load, open]);

  const existing = useMemo(
    () => new Set(state.status === "ready" ? state.result.existingModelIds : []),
    [state],
  );
  const visibleModels = useMemo(() => {
    if (state.status !== "ready") return [];
    const needle = query.trim().toLowerCase();
    return state.result.models.filter((model) => !needle || model.modelId.toLowerCase().includes(needle));
  }, [query, state]);
  const existingContextWindows = state.status === "ready" ? state.result.existingContextWindows : undefined;
  const reasoningRefreshable = new Set(state.status === "ready" ? (state.result.existingReasoningRefreshable ?? []) : []);
  const isSelectable = (model: DiscoveredModel) =>
    model.kind !== "embedding" &&
    (!existing.has(model.modelId) ||
      smallerServingWindow(model, existingContextWindows) !== undefined ||
      reasoningRefreshable.has(model.modelId));
  const selectable = visibleModels.filter(isSelectable);
  const selectedUpdates = [...selected].filter((modelId) => existing.has(modelId)).length;
  const allVisibleSelected = selectable.length > 0 && selectable.every((model) => selected.has(model.modelId));

  const toggle = (modelId: string, checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(modelId);
      else next.delete(modelId);
      return next;
    });
  };
  const toggleAllVisible = (checked: boolean) => {
    setSelected((current) => {
      const next = new Set(current);
      for (const model of selectable) {
        if (checked) next.add(model.modelId);
        else next.delete(model.modelId);
      }
      return next;
    });
  };

  const add = async () => {
    if (state.status !== "ready" || selected.size === 0) return;
    setAdding(true);
    setAddError(null);
    try {
      await onAddModels(
        state.result.runtime,
        state.result.models.filter((model) => selected.has(model.modelId)),
      );
      onOpenChange(false);
    } catch (error) {
      setAddError(error instanceof Error ? error.message : String(error));
    } finally {
      setAdding(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (!adding ? onOpenChange(next) : undefined)}>
      <DialogContent
        className="flex max-h-[80vh] flex-col gap-4 sm:max-w-2xl"
        onCloseAutoFocus={(event) => {
          const opener = openerRef.current;
          openerRef.current = null;
          // A connected opener gets focus back from DialogContent itself.
          if (!opener || opener.isConnected) return;
          // Adding models re-renders the provider card and replaces the "Fetch models" button.
          const testId = opener.getAttribute("data-testid");
          const replacement =
            document.querySelector<HTMLElement>(
              `[data-discovery-provider="${CSS.escape(providerId)}"]`,
            ) ?? (testId ? document.querySelector<HTMLElement>(`[data-testid="${CSS.escape(testId)}"]`) : null);
          if (!replacement) return;
          event.preventDefault();
          replacement.focus({ preventScroll: true });
        }}
      >
        <DialogHeader>
          <DialogTitle>
            {intl.formatMessage(
              { id: "settings.modelProvider.discovery.title" },
              { provider: providerName ?? providerId },
            )}
          </DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "settings.modelProvider.discovery.description" })}
          </DialogDescription>
        </DialogHeader>

        {state.status === "loading" ? (
          <div className="flex items-center gap-2 py-8 text-ui-base text-foreground-subtle" role="status">
            <Loader2Icon className="size-4 animate-spin" aria-hidden="true" />
            {intl.formatMessage({ id: "settings.modelProvider.discovery.loading" })}
          </div>
        ) : state.status === "failed" ? (
          <div className="flex flex-col items-start gap-3 py-4" role="alert">
            <p className="flex items-start gap-2 text-ui-base text-destructive">
              <AlertTriangleIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
              {state.message}
            </p>
            <Button type="button" variant="secondary" onClick={() => void load()}>
              <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
              {intl.formatMessage({ id: "settings.modelProvider.discovery.retry" })}
            </Button>
          </div>
        ) : (
          <>
            {state.result.notes.map((note) => (
              <p key={note} className="flex items-start gap-2 text-ui-sm text-foreground-subtle">
                <InfoIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
                {note}
              </p>
            ))}
            {state.result.models.length === 0 ? (
              <p className="py-6 text-ui-base text-foreground-subtle">
                {intl.formatMessage({ id: "settings.modelProvider.discovery.empty" })}
              </p>
            ) : (
              <>
                <div className="flex items-center gap-3">
                  <div className="relative flex-1">
                    <SearchIcon
                      className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-foreground-subtlest"
                      aria-hidden="true"
                    />
                    <Input
                      {...TECHNICAL_INPUT_ATTRIBUTES}
                      value={query}
                      onChange={(event) => setQuery(event.target.value)}
                      placeholder={intl.formatMessage({ id: "settings.modelProvider.discovery.filter" })}
                      aria-label={intl.formatMessage({ id: "settings.modelProvider.discovery.filter" })}
                      className="pl-8"
                    />
                  </div>
                  <label className="flex shrink-0 items-center gap-2 text-ui-sm text-foreground-subtle">
                    <Checkbox
                      checked={allVisibleSelected}
                      disabled={selectable.length === 0}
                      onCheckedChange={(checked) => toggleAllVisible(checked === true)}
                    />
                    {intl.formatMessage({ id: "settings.modelProvider.discovery.selectAll" })}
                  </label>
                </div>
                <ul
                  className="min-h-0 flex-1 divide-y divide-border overflow-y-auto rounded-lg border border-border"
                  aria-label={intl.formatMessage({ id: "settings.modelProvider.discovery.listLabel" })}
                >
                  {visibleModels.map((model) => (
                    <DiscoveredModelRow
                      key={model.modelId}
                      model={model}
                      added={existing.has(model.modelId)}
                      configuredContextWindow={smallerServingWindow(model, existingContextWindows)}
                      reasoningRefresh={reasoningRefreshable.has(model.modelId)}
                      {...(memoryTotalBytes !== undefined ? { memoryTotalBytes } : {})}
                      checked={selected.has(model.modelId)}
                      onCheckedChange={(checked) => toggle(model.modelId, checked)}
                    />
                  ))}
                </ul>
              </>
            )}
          </>
        )}

        {addError ? (
          <p className="text-ui-sm text-destructive" role="alert">
            {addError}
          </p>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" disabled={adding} onClick={() => onOpenChange(false)}>
            {intl.formatMessage({ id: "settings.modelProvider.discovery.cancel" })}
          </Button>
          <Button
            type="button"
            disabled={state.status !== "ready" || selected.size === 0 || adding}
            onClick={() => void add()}
          >
            {adding ? <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" /> : null}
            {intl.formatMessage(
              {
                id:
                  selectedUpdates > 0
                    ? `settings.modelProvider.discovery.apply.${selected.size === 1 ? "one" : "other"}`
                    : `settings.modelProvider.discovery.add.${pluralKey(selected.size)}`,
              },
              { count: selected.size },
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

function DiscoveredModelRow({
  model,
  added,
  configuredContextWindow,
  reasoningRefresh = false,
  memoryTotalBytes,
  checked,
  onCheckedChange,
}: {
  model: DiscoveredModel;
  added: boolean;
  /** This Mac's memory when the provider runs on this Mac; the row then shows its fit. */
  memoryTotalBytes?: number;
  /** Set when the model is added and its server serves a smaller window than this one. */
  configuredContextWindow?: number;
  /** Set when the model is added and its server now reports reasoning levels it lacks. */
  reasoningRefresh?: boolean;
  checked: boolean;
  onCheckedChange: (checked: boolean) => void;
}) {
  const { intl } = useOrvletIntl();
  const refreshable = added && (configuredContextWindow !== undefined || reasoningRefresh);
  const disabled = (added && !refreshable) || model.kind === "embedding";
  const checkboxId = `discovered-model-${model.modelId}`;
  return (
    <li className="flex items-start gap-3 px-3 py-2.5">
      <Checkbox
        id={checkboxId}
        className="mt-0.5"
        checked={refreshable ? checked : added || checked}
        disabled={disabled}
        onCheckedChange={(value) => onCheckedChange(value === true)}
      />
      <label htmlFor={checkboxId} className="min-w-0 flex-1 space-y-1">
        <span className="flex min-w-0 items-center gap-2"><ModelMark label={model.modelId} className="size-4" /><span className="min-w-0 truncate text-ui-sm font-medium text-foreground" title={model.modelId}>{formatModelDisplayName(model.modelId)}</span></span>
        <span className="flex flex-wrap gap-1.5">
          <ModelCapabilityChips facts={model} />
          <ModelServingBadges model={model} memoryTotalBytes={memoryTotalBytes} />
          {added ? (
            <Badge variant="outline">{intl.formatMessage({ id: "settings.modelProvider.discovery.added" })}</Badge>
          ) : null}
          {added && reasoningRefresh ? (
            <Badge variant="outline" data-discovery-reasoning-refresh="true">
              Reasoning levels available
            </Badge>
          ) : null}
          {added && configuredContextWindow !== undefined && model.contextWindow !== undefined ? (
            <Badge
              variant="destructive"
              title={intl.formatMessage({ id: "settings.modelProvider.discovery.smallerWindowHelp" })}
              data-discovery-smaller-window={model.contextWindow}
            >
              {intl.formatMessage(
                { id: "settings.modelProvider.discovery.smallerWindow" },
                {
                  serving: formatContextWindowTokens(model.contextWindow),
                  configured: formatContextWindowTokens(configuredContextWindow),
                },
              )}
            </Badge>
          ) : null}
          {model.kind === "embedding" ? (
            <Badge variant="outline">{intl.formatMessage({ id: "settings.modelProvider.discovery.embedding" })}</Badge>
          ) : null}
          {model.kind === "completion" ? <Badge variant="outline" title="Fill-in-the-middle completion model for editor autocomplete">FIM completion</Badge> : null}
          {model.kind === "chat" && model.supportsToolCall === false ? (
            <Badge variant="destructive">
              {intl.formatMessage({ id: "settings.modelProvider.discovery.noTools" })}
            </Badge>
          ) : null}
        </span>
      </label>
    </li>
  );
}
