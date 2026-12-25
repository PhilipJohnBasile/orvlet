// Stop thinking for a task on the Orvlet Engine (specs/orvlet-engine-cache-and-reasoning.md,
// "Reasoning control"): ends the model's reasoning early; the model then answers from what it has
// thought, and the task continues.
import { useState } from "react";
import { Loader2Icon, SquareIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { toast } from "@/components/ui/toast.js";

export function StopThinkingButton({
  rowId,
  onStopThinking,
}: {
  rowId: number;
  onStopThinking: () => Promise<string | null>;
}) {
  const [state, setState] = useState<"idle" | "stopping" | "stopped">("idle");
  return (
    <div className="mt-1 flex items-center gap-2">
      <Button
        type="button"
        size="sm"
        variant="outline"
        disabled={state !== "idle"}
        data-testid={`v4-stop-thinking-${rowId}`}
        onClick={() => {
          setState("stopping");
          void onStopThinking()
            .then((failure) => {
              if (failure) {
                setState("idle");
                toast(`Stop thinking: ${failure}`, { variant: "warning" });
              } else setState("stopped");
            })
            .catch((error: unknown) => {
              setState("idle");
              toast(`Stop thinking failed: ${error instanceof Error ? error.message : String(error)}`, { variant: "warning" });
            });
        }}
      >
        {state === "stopping" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : <SquareIcon aria-hidden="true" />}
        {state === "stopped" ? "Answering now" : "Stop thinking"}
      </Button>
    </div>
  );
}
