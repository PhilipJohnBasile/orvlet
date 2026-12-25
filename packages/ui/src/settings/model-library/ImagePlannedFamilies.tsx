/**
 * Image families named in the Library with a fit verdict for this Mac (row 2654;
 * specs/orvlet-engine-images.md, "Kandinsky 6 and SANA-WM listing"). Each family is listed whether or
 * not a checkpoint is placed; a placed one is sized from its files. **Make a test image** is offered
 * only when the engine reports the checkpoint as a runnable image model of the family, and otherwise
 * the row says exactly what is missing.
 */
import { listPlannedImageFamilies, ORVLET_ENGINE_OVERHEAD_BYTES, type OrvletEngineModel } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ModelFitBadge } from "@/settings/local-models/ModelFitBadge.js";

export function ImagePlannedFamilies({ models, totalMemoryBytes, onTest }: {
  models: readonly OrvletEngineModel[];
  totalMemoryBytes: number | undefined;
  /** Runs one test image with a runnable checkpoint (the panel's own generate path). */
  onTest?: (modelId: string) => void;
}) {
  const rows = listPlannedImageFamilies(models, totalMemoryBytes);
  return (
    <div className="space-y-2" data-testid="images-families">
      <h3 className="text-ui-sm font-medium text-foreground">Other image families</h3>
      <ul className="space-y-2">
        {rows.map((row) => (
          <li key={row.family.id} className="space-y-1 rounded-md border border-border px-3 py-2"
            data-testid={`images-family-${row.family.id}`} data-state={row.state} data-runnable={row.runnable ? "true" : "false"}>
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-ui-sm font-medium text-foreground">{row.family.name}</span>
              {row.model ? (
                <ModelFitBadge fit={{ weightsBytes: row.model.sizeBytes, overheadBytes: ORVLET_ENGINE_OVERHEAD_BYTES,
                  ...(totalMemoryBytes !== undefined ? { totalMemoryBytes } : {}) }} />
              ) : null}
              <Button type="button" size="sm" variant="outline" className="ml-auto" data-testid={`images-family-test-${row.family.id}`}
                disabled={!row.runnable || !onTest} title={row.testImageBlocker}
                onClick={() => row.model && onTest?.(row.model.id)}>
                Make a test image
              </Button>
            </div>
            <p className="text-ui-xs text-foreground-subtle" data-testid={`images-family-summary-${row.family.id}`}>{row.summary}</p>
            {row.testImageBlocker ? (
              <p className="text-ui-xs text-foreground-subtle" data-testid={`images-family-blocker-${row.family.id}`}>{row.testImageBlocker}</p>
            ) : null}
          </li>
        ))}
      </ul>
    </div>
  );
}
