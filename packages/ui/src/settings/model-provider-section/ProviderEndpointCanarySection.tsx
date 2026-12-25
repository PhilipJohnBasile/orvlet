/**
 * Canary of a local endpoint pool (specs/ollama-endpoint-pools.md, "Circuit and canary"): the user
 * picks one pool member and the share of new requests it receives, reads its record and circuit
 * from this Host, and decides: roll it back (remove it from the pool) or end the canary and keep it
 * as an ordinary member. Orvlet never rolls a canary back or promotes it by itself.
 */
import { useCallback, useEffect, useState } from "react";
import type { EndpointPoolStatusView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import { useServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";

export interface EndpointPoolConfig {
  readonly providerIds: readonly string[];
  readonly canary?: { readonly providerId: string; readonly percent: number } | null;
}

export const CANARY_PERCENT_CHOICES = [5, 10, 25, 50] as const;
const NONE = "none";

const CIRCUIT_LABELS = {
  closed: "accepting requests",
  open: "paused after a failure",
  "half-open": "one trial request allowed",
} as const;

/** The pool after rolling the canary back: the member is removed and the canary ends. */
export function rolledBackPool(pool: EndpointPoolConfig): EndpointPoolConfig | null {
  const canaryId = pool.canary?.providerId;
  const providerIds = pool.providerIds.filter((id) => id !== canaryId);
  return providerIds.length > 0 ? { providerIds } : null;
}

/** The pool after ending the canary and keeping the member. */
export function keptPool(pool: EndpointPoolConfig): EndpointPoolConfig {
  return { providerIds: [...pool.providerIds] };
}

export function withCanary(pool: EndpointPoolConfig, providerId: string, percent: number): EndpointPoolConfig {
  return providerId === NONE ? keptPool(pool) : { providerIds: [...pool.providerIds], canary: { providerId, percent } };
}

/** One plain-English line for the canary's record. */
export function describeCanary(status: NonNullable<EndpointPoolStatusView["canary"]>, name: string): string {
  const failures = status.failed + status.partialStreamFailures;
  const partial = status.partialStreamFailures > 0 ? ` (${status.partialStreamFailures} cut off after output began)` : "";
  return `${name} at ${status.baseUrl || "its saved endpoint"} received ${status.admitted} ${status.admitted === 1 ? "request" : "requests"}: ${status.succeeded} succeeded, ${failures} failed${partial}, ${status.cancelled} cancelled. Circuit: ${CIRCUIT_LABELS[status.circuit]}.`;
}

export function ProviderEndpointCanarySection({
  providerId,
  pool,
  memberNames,
  disabledReason,
  onSave,
}: {
  providerId: string;
  pool: EndpointPoolConfig;
  memberNames: Readonly<Record<string, string>>;
  disabledReason?: string;
  onSave: (pool: EndpointPoolConfig | null) => Promise<void>;
}) {
  const { providerSettingsService } = useServices();
  const [status, setStatus] = useState<EndpointPoolStatusView | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const canary = pool.canary ?? null;
  const signature = JSON.stringify(pool);

  const refresh = useCallback(async () => {
    try {
      setStatus(await providerSettingsService.getEndpointPoolStatus(providerId));
    } catch (cause) {
      logger.warn("[ProviderEndpointCanarySection] Could not read the endpoint pool status", {
        providerId,
        error: cause instanceof Error ? cause.message : String(cause),
      });
    }
  }, [providerId, providerSettingsService]);

  useEffect(() => {
    void refresh();
  }, [refresh, signature]);

  const save = async (next: EndpointPoolConfig | null) => {
    if (saving || disabledReason) return;
    setSaving(true);
    setError(null);
    try {
      await onSave(next);
    } catch {
      setError("Orvlet could not save the canary.");
    } finally {
      setSaving(false);
    }
  };

  const nameOf = (id: string) => memberNames[id] ?? id;
  const record = canary && status?.canary?.endpointId === canary.providerId ? status.canary : undefined;
  const disabled = Boolean(disabledReason) || saving;

  return (
    <section className="space-y-3 border-t border-border pt-4" data-testid="provider-endpoint-canary">
      <div>
        <h3 className="text-ui-base font-medium text-foreground">Canary</h3>
        <p className="mt-1 text-ui-sm text-foreground-subtle">
          Send a share of new requests to one pool endpoint to try it. A failing endpoint is paused and then gets one trial request at a time. A request that fails, even after its answer began, is never sent again to another endpoint. You decide whether to roll the canary back.
        </p>
      </div>
      <div className="flex flex-wrap gap-3">
        <div className="min-w-48">
          <label htmlFor={`canary-member-${providerId}`} className="mb-1 block text-ui-caption text-foreground-subtle">Endpoint</label>
          <Select
            value={canary?.providerId ?? NONE}
            disabled={disabled}
            onValueChange={(value) => void save(withCanary(pool, value, canary?.percent ?? CANARY_PERCENT_CHOICES[1]))}
          >
            <SelectTrigger id={`canary-member-${providerId}`} size="lg" className="w-full justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent align="start">
              <SelectItem value={NONE}>No canary</SelectItem>
              {pool.providerIds.map((id) => (
                <SelectItem key={id} value={id}>{nameOf(id)}</SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        {canary ? (
          <div className="min-w-32">
            <label htmlFor={`canary-share-${providerId}`} className="mb-1 block text-ui-caption text-foreground-subtle">Share of new requests</label>
            <Select
              value={String(canary.percent)}
              disabled={disabled}
              onValueChange={(value) => void save(withCanary(pool, canary.providerId, Number(value)))}
            >
              <SelectTrigger id={`canary-share-${providerId}`} size="lg" className="w-full justify-between">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {CANARY_PERCENT_CHOICES.map((percent) => (
                  <SelectItem key={percent} value={String(percent)}>{percent}%</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        ) : null}
      </div>
      {canary ? (
        <div className="space-y-2" data-testid="provider-endpoint-canary-record">
          <p className="text-ui-sm text-foreground">
            {record ? describeCanary(record, nameOf(canary.providerId)) : `${nameOf(canary.providerId)} has received no request on this Mac since it was chosen.`}
          </p>
          {record?.rollbackRecommended ? (
            <p role="alert" className="text-ui-sm text-destructive">This canary failed. Review its failures, then roll it back or keep it.</p>
          ) : null}
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void refresh()}>Refresh</Button>
            <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void save(rolledBackPool(pool))}>
              Roll back: remove {nameOf(canary.providerId)} from the pool
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={disabled} onClick={() => void save(keptPool(pool))}>
              Keep as a pool endpoint
            </Button>
          </div>
        </div>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </section>
  );
}
