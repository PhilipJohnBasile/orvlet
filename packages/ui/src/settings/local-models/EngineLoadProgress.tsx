/** A chat-model load on the Orvlet Engine card (specs/orvlet-engine-load-progress.md). */
import { Loader2Icon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Progress } from "@/components/ui/progress.js";
import type { EngineLoadView } from "./orvletEngineShared.js";

export function EngineLoadProgress({
  view,
  cancelling,
  onCancel,
}: {
  view: EngineLoadView;
  cancelling: boolean;
  onCancel: () => void;
}) {
  if (!view.active) {
    return (
      <p className="text-foreground-subtle" data-testid="orvlet-engine-load-outcome" role="status">
        {view.title}
        {view.error ? ` ${view.error}` : ""}
      </p>
    );
  }
  return (
    <div className="space-y-2" data-testid="orvlet-engine-load-progress">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 truncate text-foreground" role="status">
          {view.title}
          {view.percentLabel ? ` · ${view.percentLabel}` : "…"}
        </p>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={cancelling}
          data-testid="orvlet-engine-cancel-load"
          onClick={onCancel}
        >
          {cancelling ? (
            <Loader2Icon data-icon="inline-start" className="animate-spin" aria-hidden="true" />
          ) : (
            <SquareIcon data-icon="inline-start" aria-hidden="true" />
          )}
          Cancel load
        </Button>
      </div>
      {view.percent === null ? (
        <Progress aria-label={view.title} indicatorClassName="animate-pulse" value={null} className="opacity-60" />
      ) : (
        <Progress aria-label={view.title} value={view.percent} />
      )}
      {view.evicted ? (
        <p className="text-ui-sm text-foreground-subtle">{`Unloaded ${view.evicted} to make room.`}</p>
      ) : null}
    </div>
  );
}
