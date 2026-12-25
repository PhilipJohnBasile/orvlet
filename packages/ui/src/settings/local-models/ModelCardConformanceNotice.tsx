import { useEffect, useState } from "react";
import { checkModelCardConformance, type OrvletEngineModelCard } from "@orvlet/shared/model-card-conformance";
import type { OrvletEngineSampledValue } from "@orvlet/shared/orvlet-engine-tuning";
import { Button } from "@/components/ui/button.js";
import { useServices } from "@/hooks/useServices.js";

/** Effective sampling values by the names the Engine reports them under. */
export function effectiveSamplingOf(sampling: readonly OrvletEngineSampledValue[]) {
  const value = (name: string) => sampling.find((item) => item.name === name)?.value;
  return { temperature: value("temperature"), topP: value("top_p"), topK: value("top_k") };
}

/**
 * Compares the loaded model's effective sampling and chat template with its model folder
 * (specs/engine-model-tuning.md, "Model-card conformance check"). Applying writes the card values through
 * the caller's per-model override, the existing settings owner.
 */
export function ModelCardConformanceNotice(props: {
  model: string;
  sampling: readonly OrvletEngineSampledValue[];
  card: OrvletEngineModelCard | undefined;
  disabled: boolean;
  onApply(values: { temperature?: number; topP?: number; topK?: number }): void;
}) {
  const { providerSettingsService } = useServices();
  const [template, setTemplate] = useState<string | undefined>();
  const hasCardTemplate = props.card?.chatTemplate !== undefined;
  useEffect(() => {
    if (!hasCardTemplate) return undefined;
    let live = true;
    void (async () => {
      try {
        const view = await providerSettingsService.orvletEngineChatTemplate("read", props.model);
        if (live && "installed" in view) setTemplate(view.overrides.default ?? view.installed.default);
      } catch {
        // The template editor reports its own errors; without a template the comparison is skipped.
      }
    })();
    return () => {
      live = false;
    };
  }, [hasCardTemplate, props.model, providerSettingsService]);
  if (!props.card) return null;
  const result = checkModelCardConformance({
    modelName: props.model,
    effective: effectiveSamplingOf(props.sampling),
    card: props.card,
    ...(template === undefined ? {} : { effectiveChatTemplate: template }),
  });
  if (result.findings.length === 0) return null;
  const applicable = result.applicable;
  return (
    <div className="space-y-1" data-testid="orvlet-engine-card-conformance">
      {result.findings.map((finding) => (
        <p
          key={finding.id}
          className={finding.severity === "warning" ? "text-ui-sm text-warning" : "text-ui-sm text-foreground-subtle"}
          data-severity={finding.severity}
        >
          {finding.message}
        </p>
      ))}
      {applicable ? (
        <Button
          size="sm"
          type="button"
          variant="outline"
          disabled={props.disabled}
          data-testid="orvlet-engine-card-apply"
          onClick={() => props.onApply(applicable)}
        >
          Apply model card defaults
        </Button>
      ) : null}
    </div>
  );
}
