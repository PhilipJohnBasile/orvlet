import type { DesignImplementationSelection } from "@orvlet/shared/design-canvas";
import { Button } from "@/components/ui/button.js";

export function DesignImplementationChip({
  selection,
  onRemove,
}: {
  selection: DesignImplementationSelection;
  onRemove: () => void;
}) {
  return (
    <div
      className="flex min-w-0 items-center gap-2 rounded-lg border border-border bg-card px-2 py-1 text-ui-sm"
      data-testid="design-implementation-context"
    >
      <div className="min-w-0">
        <div className="truncate">
          {selection.prototype.path.split(/[\\/]/).at(-1)} · {selection.frame.id}
        </div>
        <div
          className="truncate font-mono text-ui-xs text-foreground-subtle"
          title={selection.prototype.versionHash}
        >
          Version {selection.prototype.versionHash.slice(0, 12)} ·{" "}
          {selection.decision.path.split(/[\\/]/).at(-1)}
        </div>
      </div>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={onRemove}
        aria-label="Remove chosen design"
      >
        Remove
      </Button>
    </div>
  );
}
