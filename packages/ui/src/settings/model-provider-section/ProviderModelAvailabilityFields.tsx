/**
 * Availability records of a model per surface (specs/model-capability-lifecycle.md): what the user
 * knows from dated official notices, how each record applies to this provider, and an on-demand
 * check of the provider's own model list today. Records never block requests, disable, hide or
 * delete a model.
 */
import { useState } from "react";
import { PlusIcon, RefreshCwIcon, Trash2 } from "lucide-react";
import {
  describeModelLifecycleRecord,
  MODEL_LIFECYCLE_STAGE_LABELS,
  MODEL_SURFACE_SHORT_LABELS,
  resolveModelLifecycle,
  resolveProviderSurface,
  todayIsoDate,
  type ProviderApiType,
  type ProviderCredentialSourceType,
} from "@orvlet/provider";
import {
  MODEL_LIFECYCLE_MAX_RECORDS,
  MODEL_LIFECYCLE_STAGES,
  MODEL_SURFACES,
  type ModelSurface,
} from "@orvlet/shared/model-config";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useServices } from "@/hooks/useServices.js";
import { TECHNICAL_INPUT_ATTRIBUTES } from "@/lib/technicalInputAttributes.js";
import { logger } from "@/logger.js";
import { BooleanModelOption } from "@/settings/model-provider-section/ProviderModelMetadataFields.js";
import {
  parseProviderModelLifecycleDraft,
  type ProviderModelLifecycleDraft,
} from "@/settings/model-provider-section/ProviderModelMetadata.js";

/** The provider facts availability needs (a subset of the model editor's request context). */
export interface ProviderModelAvailabilityContext {
  readonly providerId?: string;
  readonly apiType: ProviderApiType;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly baseUrl?: string | null;
}

/** The availability lines for the edited records on this provider's surface (also used by tests). */
export function modelAvailabilityLines(input: {
  readonly context?: ProviderModelAvailabilityContext;
  readonly records: readonly ProviderModelLifecycleDraft[];
  readonly today?: string;
}): readonly string[] {
  const parsed = parseProviderModelLifecycleDraft(input.records);
  if (parsed === null) return ["Some records are incomplete; fix them to see how they apply."];
  const surface: ModelSurface = input.context
    ? resolveProviderSurface({
        baseUrl: input.context.baseUrl ?? null,
        credentialSourceType: input.context.credentialSourceType ?? null,
      })
    : "api";
  const resolution = resolveModelLifecycle({
    records: parsed ?? [],
    surface,
    ...(input.today ? { today: input.today } : {}),
  });
  const lines = [
    `This provider's surface: ${MODEL_SURFACE_SHORT_LABELS[surface]}. ${
      resolution.current ? describeModelLifecycleRecord(resolution.current) : "No record for this surface."
    }`,
  ];
  for (const record of resolution.elsewhere) {
    lines.push(`Elsewhere, not applied here: ${describeModelLifecycleRecord(record)}`);
  }
  if (parsed !== undefined) {
    lines.push("Records never block requests, disable, hide or delete the model; the provider's answer decides.");
  }
  return lines;
}

/** The sentence for a check of the provider's model list (also used by tests). */
export function availabilityCheckLine(input: {
  readonly modelId: string;
  readonly listedIds?: readonly string[];
  readonly error?: string;
  readonly today: string;
}): string {
  if (input.error !== undefined) return `Could not check on ${input.today}: ${input.error}`;
  const listed = (input.listedIds ?? []).includes(input.modelId);
  return listed
    ? `Listed by this provider on ${input.today}. A listing is not an entitlement: the provider's answer to a request decides.`
    : `Not in this provider's model list on ${input.today}. Some providers list only part of what an account can use; nothing was changed.`;
}

function AvailabilityCheck({ providerId, modelId }: { providerId: string; modelId: string }) {
  const { providerSettingsService } = useServices();
  const [checking, setChecking] = useState(false);
  const [line, setLine] = useState<string | null>(null);
  const check = async () => {
    setChecking(true);
    const today = todayIsoDate();
    try {
      const response = await providerSettingsService.discoverModels(providerId);
      setLine(
        response.ok
          ? availabilityCheckLine({ modelId, listedIds: response.models.map((model) => model.modelId), today })
          : availabilityCheckLine({ modelId, error: response.error.message, today }),
      );
    } catch (error) {
      logger.warn("[ModelAvailability] Checking the provider's model list failed", error);
      setLine(availabilityCheckLine({ modelId, error: error instanceof Error ? error.message : String(error), today }));
    } finally {
      setChecking(false);
    }
  };
  return (
    <div className="space-y-1" data-model-availability-check="true">
      <Button type="button" variant="secondary" size="sm" disabled={checking || !modelId} onClick={() => void check()}>
        <RefreshCwIcon data-icon="inline-start" aria-hidden="true" />
        Check this provider's model list now
      </Button>
      {line ? (
        <p className="text-ui-caption text-foreground-subtle" data-model-availability-check-result="true">
          {line}
        </p>
      ) : null}
    </div>
  );
}

export function ProviderModelAvailabilityFields({
  records,
  modelId,
  context,
  onChange,
}: {
  records: readonly ProviderModelLifecycleDraft[];
  modelId: string;
  context?: ProviderModelAvailabilityContext;
  onChange: (records: readonly ProviderModelLifecycleDraft[]) => void;
}) {
  const setRecord = (index: number, patch: Partial<ProviderModelLifecycleDraft>) =>
    onChange(records.map((record, position) => (position === index ? { ...record, ...patch } : record)));
  const usedSurfaces = new Set(records.map((record) => record.surface));
  const nextSurface = MODEL_SURFACES.find((surface) => !usedSurfaces.has(surface));
  return (
    <div data-model-availability="true" className="space-y-2">
      <div className="text-ui-caption text-foreground-subtle">Availability</div>
      {records.map((record, index) => (
        <div
          key={`${record.surface}:${index}`}
          className="space-y-2 rounded-lg border border-input-border p-2"
          data-model-availability-record={record.surface}
        >
          <div className="flex flex-wrap items-center gap-2">
            <Select value={record.surface} onValueChange={(surface) => setRecord(index, { surface: surface as ModelSurface })}>
              <SelectTrigger size="lg" className="min-w-44" aria-label="Surface">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {MODEL_SURFACES.map((surface) => (
                  <SelectItem key={surface} value={surface} disabled={surface !== record.surface && usedSurfaces.has(surface)}>
                    {MODEL_SURFACE_SHORT_LABELS[surface]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={record.stage}
              onValueChange={(stage) => setRecord(index, { stage: stage as ProviderModelLifecycleDraft["stage"] })}
            >
              <SelectTrigger size="lg" className="min-w-32" aria-label="Stage">
                <SelectValue />
              </SelectTrigger>
              <SelectContent align="start">
                {MODEL_LIFECYCLE_STAGES.map((stage) => (
                  <SelectItem key={stage} value={stage}>
                    {MODEL_LIFECYCLE_STAGE_LABELS[stage]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input
              {...TECHNICAL_INPUT_ATTRIBUTES}
              size="lg"
              className="w-36 font-mono"
              aria-label="Date"
              placeholder="YYYY-MM-DD"
              value={record.date}
              onChange={(event) => setRecord(index, { date: event.target.value })}
            />
            <BooleanModelOption
              label="Restricted access"
              selected={record.restricted}
              onToggle={() => setRecord(index, { restricted: !record.restricted })}
            />
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Remove availability record"
              title="Remove availability record"
              onClick={() => onChange(records.filter((_, position) => position !== index))}
            >
              <Trash2 className="size-3.5" />
            </Button>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-ui-caption text-foreground-subtle">Trial, credit or partnership access ends</span>
            <Input
              {...TECHNICAL_INPUT_ATTRIBUTES}
              size="lg"
              className="w-36 font-mono"
              aria-label="Access ends"
              placeholder="YYYY-MM-DD"
              value={record.accessEnds ?? ""}
              onChange={(event) => setRecord(index, { accessEnds: event.target.value })}
            />
          </div>
          <Input
            {...TECHNICAL_INPUT_ATTRIBUTES}
            size="lg"
            aria-label="Source"
            placeholder="Source (https://…)"
            value={record.source}
            onChange={(event) => setRecord(index, { source: event.target.value })}
          />
          <Input
            size="lg"
            aria-label="Note"
            placeholder="Note"
            maxLength={500}
            value={record.note}
            onChange={(event) => setRecord(index, { note: event.target.value })}
          />
        </div>
      ))}
      {nextSurface && records.length < MODEL_LIFECYCLE_MAX_RECORDS ? (
        <Button
          type="button"
          variant="secondary"
          size="sm"
          data-model-availability-add="true"
          onClick={() =>
            onChange([
              ...records,
              { surface: nextSurface, stage: "current", date: "", restricted: false, source: "", note: "", accessEnds: "" },
            ])
          }
        >
          <PlusIcon data-icon="inline-start" aria-hidden="true" />
          Add availability record
        </Button>
      ) : null}
      <ul className="space-y-0.5 text-ui-caption text-foreground-subtle" data-model-availability-summary="true">
        {modelAvailabilityLines({ ...(context ? { context } : {}), records }).map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
      {context?.providerId ? <AvailabilityCheck providerId={context.providerId} modelId={modelId.trim()} /> : null}
    </div>
  );
}
