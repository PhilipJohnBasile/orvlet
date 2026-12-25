// Usage view controls (rows 3118, 3119; specs/model-cost-and-budgets.md, "Usage view"): the model
// filter (hide listed / show only listed, optionally `provider/model`), invalid entries flagged, the
// Map to table that moves a model's tokens and cost under another model's name and price, and a Set
// price shortcut on unpriced models. The stored usage never changes; the controls only change what
// the page shows.
import { useEffect, useMemo, useState } from "react";
import {
  EMPTY_USAGE_MODEL_VIEW,
  formatUsageModelIdentityAccessibleName,
  formatUsageModelIdentityReference,
  isValidUsageModelIdentity,
  parseUsageModelEntries,
  resolveUsageModelView,
  USAGE_MODEL_VIEW_MAX_ENTRIES,
  usageModelIdentityFromRow,
  usageModelIdentityKey,
  type UsageCatalogModel,
  type UsageModelIdentity,
  type UsageModelView,
  type UsageModelViewResult,
} from "@orvlet/shared/usage-model-view";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Textarea } from "@/components/ui/textarea.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export const TID_USAGE_MODEL_VIEW = "usage-model-view";

const MODE_LABEL = { off: "Show all models", hide: "Hide the listed models", only: "Show only the listed models" } as const;

function rowLabel(identity: UsageModelIdentity, repeated: boolean): string {
  return repeated || identity.modelId.includes("/") || identity.providerId === null
    ? `${identity.modelId} (${identity.providerId ?? "unknown provider"})`
    : identity.modelId;
}

export function UsageModelViewControls({
  view,
  result,
  rawSnapshot,
  catalog,
  onChange,
  onSetPrice,
}: {
  view: UsageModelView;
  result: UsageModelViewResult;
  /** The snapshot before the view, so every model can still be mapped or unmapped. */
  rawSnapshot: AppUsageSnapshot;
  catalog: readonly UsageCatalogModel[];
  onChange: (next: UsageModelView) => void;
  onSetPrice?: (() => void) | undefined;
}) {
  const [capacityError, setCapacityError] = useState<string | null>(null);
  useEffect(() => setCapacityError(null), [view]);
  const [draft, setDraft] = useState(view.filter.entries.join("\n"));
  useEffect(() => setDraft(view.filter.entries.join("\n")), [view.filter.entries]);

  const resolution = useMemo(() => resolveUsageModelView(rawSnapshot, view, catalog), [rawSnapshot, view, catalog]);
  const sourceRows = useMemo(() => {
    const byIdentity = new Map<string, UsageModelIdentity>();
    for (const row of rawSnapshot.models) {
      const identity = usageModelIdentityFromRow(row);
      if (!identity) continue;
      byIdentity.set(usageModelIdentityKey(identity), identity);
    }
    return [...byIdentity.values()];
  }, [rawSnapshot.models]);
  const sourceNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const identity of sourceRows) counts.set(identity.modelId, (counts.get(identity.modelId) ?? 0) + 1);
    return counts;
  }, [sourceRows]);
  const targetNameCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const target of resolution.targets) counts.set(target.identity.modelId, (counts.get(target.identity.modelId) ?? 0) + 1);
    return counts;
  }, [resolution.targets]);
  const unpricedSourceKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const row of rawSnapshot.models) {
      const identity = usageModelIdentityFromRow(row);
      if (identity && row.costUsd == null) keys.add(usageModelIdentityKey(identity));
    }
    return keys;
  }, [rawSnapshot.models]);
  // A model that already receives a mapping is not offered as another mapping's target, so the
  // editor has no chains. Keys are exact identities, never `provider/model` text.
  const mappedSourceKeys = useMemo(
    () => new Set(sourceRows.filter((identity) => resolution.mappingFor(identity) !== null).map(usageModelIdentityKey)),
    [resolution, sourceRows],
  );

  const saveExactMappings = (exactMappings: UsageModelView["exactMappings"]): void => {
    if (exactMappings.length > USAGE_MODEL_VIEW_MAX_ENTRIES) {
      setCapacityError(`This view already has ${USAGE_MODEL_VIEW_MAX_ENTRIES} exact mappings. Remove an existing mapping before adding another mapping or undoing an inherited mapping.`);
      return;
    }
    setCapacityError(null);
    onChange({ ...view, exactMappings });
  };

  const setMapping = (source: UsageModelIdentity, target: UsageModelIdentity): void => {
    const sourceKey = usageModelIdentityKey(source);
    const exactMappings = view.exactMappings.filter((mapping) => usageModelIdentityKey(mapping.source) !== sourceKey);
    exactMappings.push({ source, target });
    saveExactMappings(exactMappings);
  };

  const undoMapping = (identity: UsageModelIdentity): void => {
    const sourceKey = usageModelIdentityKey(identity);
    const exactMappings = view.exactMappings.filter((mapping) => usageModelIdentityKey(mapping.source) !== sourceKey);
    // Keep legacy wildcards intact for other providers. A self-target suppresses only this row.
    const inherited = resolveUsageModelView(rawSnapshot, { ...view, exactMappings }, catalog).mappingFor(identity);
    if (inherited) exactMappings.push({ source: identity, target: identity });
    saveExactMappings(exactMappings);
  };

  return (
    <section className="space-y-4 rounded-xl bg-surface p-4" data-testid={TID_USAGE_MODEL_VIEW}>
      <div className="text-ui-base font-medium text-foreground">Models in this view</div>
      {capacityError ? (
        <p role="alert" className="text-ui-sm text-destructive" data-testid="usage-model-view-capacity">{capacityError}</p>
      ) : null}
      <div className="space-y-2">
        <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          Filter
          <Select value={view.filter.mode} onValueChange={(nextValue) => onChange({ ...view, filter: { ...view.filter, mode: nextValue as UsageModelView["filter"]["mode"] } })}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" data-testid="usage-model-view-mode">
<SelectValue />
</SelectTrigger>
<SelectContent>
            {Object.entries(MODE_LABEL).map(([value, label]) => (
              <SelectItem value={value} key={value}>
                {label}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
        </label>
        {view.filter.mode !== "off" ? (
          <>
            <Textarea
              rows={3}
              aria-label="Models to filter"
              placeholder="One model per line or separated by commas. Use provider/model to limit a name to one provider."
              value={draft}
              data-testid="usage-model-view-entries"
              onChange={(event) => setDraft(event.target.value)}
              onBlur={() => onChange({ ...view, filter: { ...view.filter, entries: parseUsageModelEntries(draft) } })}
            />
            <p className="text-ui-sm text-foreground-subtle">At most {USAGE_MODEL_VIEW_MAX_ENTRIES} entries.</p>
          </>
        ) : null}
        {result.invalidEntries.length > 0 ? (
          <p className="text-ui-sm text-destructive" role="alert" data-testid="usage-model-view-invalid">
            Ignored, not a model name: {result.invalidEntries.map((entry) => (entry === "" ? "(empty)" : entry)).join(", ")}
          </p>
        ) : null}
        {result.invalidMappings.length > 0 ? (
          <div className="text-ui-sm text-destructive" role="alert" data-testid="usage-model-view-invalid-mappings">
            <div>Ignored mappings (the saved setting is kept until you choose a new target):</div>
            <ul className="list-disc pl-5">
              {result.invalidMappings.map((entry) => (
                <li key={entry}>{entry}</li>
              ))}
            </ul>
          </div>
        ) : null}
      </div>
      <div>
        <div className="mb-1 text-ui-sm text-foreground-subtle">Map to: show a model's tokens and cost under another model's name and price. Undo brings it back.</div>
        <div className="divide-y divide-border">
          {sourceRows.map((identity) => {
            const key = usageModelIdentityKey(identity);
            const id = identity.modelId;
            const mapping = resolution.mappingFor(identity);
            const repeatedName = (sourceNameCounts.get(id) ?? 0) > 1;
            const mappable = isValidUsageModelIdentity(identity);
            const ownTargetKey = key;
            const label = rowLabel(identity, repeatedName);
            const accessibleName = formatUsageModelIdentityAccessibleName(identity);
            return (
              <div
                key={key}
                className="flex min-w-0 flex-wrap items-center gap-2 py-1.5 text-ui-sm"
                data-testid="usage-model-view-row"
                data-model={key}
                data-model-id={id}
                data-provider={identity.providerId ?? ""}
              >
                <span className="min-w-0 flex-1 truncate font-mono text-foreground">
                  {label}
                  {mapping ? <span className="ml-2 text-foreground-subtle">→ {formatUsageModelIdentityReference(mapping.target)}</span> : null}
                </span>
                {mapping ? (
                  <>
                    <span className="text-foreground-subtle" data-testid="usage-model-view-mapped-to">
                      mapped to {formatUsageModelIdentityReference(mapping.target)}
                    </span>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      data-testid="usage-model-view-undo"
                      aria-label={`Undo mapping of ${accessibleName}`}
                      onClick={() => undoMapping(identity)}
                    >
                      Undo
                    </Button>
                  </>
                ) : mappable ? (
                  <Select value={toSelectValue("")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); 
                      if (!nextValue) return;
                      const target = resolution.targets.find((candidate) => usageModelIdentityKey(candidate.identity) === nextValue);
                      if (target) setMapping(identity, target.identity);
                    }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`Map ${accessibleName} to`} data-testid="usage-model-view-map">
<SelectValue />
</SelectTrigger>
<SelectContent>
                    <SelectItem value={SELECT_EMPTY_VALUE}>Map to…</SelectItem>
                    {resolution.targets
                      .filter((candidate) => {
                        const candidateKey = usageModelIdentityKey(candidate.identity);
                        return candidateKey !== ownTargetKey && !mappedSourceKeys.has(candidateKey);
                      })
                      .map((candidate) => {
                        const candidateKey = usageModelIdentityKey(candidate.identity);
                        return (
                          <SelectItem value={candidateKey} key={candidateKey}>
                            {rowLabel(candidate.identity, (targetNameCounts.get(candidate.identity.modelId) ?? 0) > 1)}
                          </SelectItem>
                        );
                      })}
                  </SelectContent>
</Select>
                ) : (
                  <span className="text-foreground-subtle" data-testid="usage-model-view-unmappable">
                    Not a usable mapping target
                  </span>
                )}
                {unpricedSourceKeys.has(key) && onSetPrice ? (
                  <Button type="button" size="sm" variant="outline" data-testid="usage-model-view-set-price" aria-label={`Set price for ${accessibleName}`} onClick={onSetPrice}>
                    Set price
                  </Button>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
      {JSON.stringify(view) !== JSON.stringify(EMPTY_USAGE_MODEL_VIEW) ? (
        <Button type="button" size="sm" variant="outline" data-testid="usage-model-view-reset" onClick={() => onChange(EMPTY_USAGE_MODEL_VIEW)}>
          Show every model again
        </Button>
      ) : null}
    </section>
  );
}
