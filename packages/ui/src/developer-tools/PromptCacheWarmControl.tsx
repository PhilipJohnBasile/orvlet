import { describePromptCacheWarmResult } from "@orvlet/shared/provider-cache-controls";
import { Button } from "@/components/ui/button.js";
import type { PromptCacheWarmState } from "@/hooks/usePromptCacheWarm.js";

export interface PromptCacheWarmControlProps {
  /** From the task's latest request controls; null before any request reported them. */
  readonly availability: "available" | "not_wired" | "unavailable" | null;
  readonly state: PromptCacheWarmState;
  readonly onWarm: () => void;
}

/**
 * Explicit warming of the task's own engine cache partition (specs/provider-cache-controls.md,
 * "Explicit warming"). Offered only when the task's latest request went to the Orvlet Engine;
 * every other provider says why nothing can be sent. A failure is never shown as a success.
 */
export function PromptCacheWarmControl({ availability, state, onWarm }: PromptCacheWarmControlProps) {
  if (availability === null) return null;
  if (availability !== "available") {
    return (
      <p className="text-ui-xs text-foreground-subtlest" data-testid="developer-tools-cache-warm" data-cache-warm={availability}>
        {availability === "not_wired"
          ? "Cache warming for this provider is not wired in Orvlet; nothing can be sent."
          : "This provider has no cache warming in Orvlet; nothing can be sent."}
      </p>
    );
  }
  const busy = state.status === "warming";
  const outcome =
    state.status === "done" ? state.result.outcome : state.status === "failed" ? "failed" : state.status;
  return (
    <div
      className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle"
      data-testid="developer-tools-cache-warm"
      data-cache-warm="available"
      data-cache-warm-outcome={outcome}
    >
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={busy}
        onClick={onWarm}
        data-testid="developer-tools-cache-warm-button"
      >
        {busy ? "Warming…" : "Warm cache"}
      </Button>
      <span className="min-w-0 flex-1">
        {state.status === "done" ? (
          <span
            className={state.result.outcome === "warmed" ? "text-foreground" : state.result.outcome === "failed" ? "text-destructive" : undefined}
            role="status"
          >
            {describePromptCacheWarmResult(state.result)}
          </span>
        ) : state.status === "failed" ? (
          <span className="text-destructive" role="status">
            Cache warming failed: {state.message}
          </span>
        ) : (
          "Prefills this task's last prompt into its own engine cache partition. Nothing is generated and no tools run."
        )}
      </span>
    </div>
  );
}
