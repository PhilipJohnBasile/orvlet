// The composer's per-turn tool-withholding chip (row 2519, specs/turn-tool-withholding.md): shows
// the tools the next message will withhold and clears them. The list applies to one message only.
import { XIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { useTurnToolWithholdingStore } from "@/v4/composer/turnToolWithholdingStore.js";

export function TurnToolWithholdingChip({ workspaceKey }: { workspaceKey: string }) {
  const tools = useTurnToolWithholdingStore((state) => state.byWorkspaceKey[workspaceKey]);
  const clear = useTurnToolWithholdingStore((state) => state.clear);
  if (!tools?.length) return null;
  return (
    <div
      className="flex flex-wrap items-center gap-1.5 px-3 pb-2"
      data-testid="turn-tool-withholding-chip"
      aria-label="Tools withheld from the next message"
    >
      <span className="inline-flex items-center gap-1 rounded-md border border-border bg-muted px-2 py-0.5 text-ui-sm">
        <span className="text-foreground-subtle">Withheld next turn:</span>
        <span className="break-all">
          {tools.includes("*") ? "All tools" : tools.join(", ")}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          className="size-5"
          aria-label="Offer these tools again"
          data-testid="turn-tool-withholding-clear"
          onClick={() => clear(workspaceKey)}
        >
          <XIcon className="size-3" aria-hidden />
        </Button>
      </span>
    </div>
  );
}
