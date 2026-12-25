import { LightbulbIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";

export function ViewportPromptSuggestion({
  text,
  onUse,
  onDismiss,
}: {
  text: string;
  onUse(): void;
  onDismiss(): void;
}) {
  return (
    <div className="flex shrink-0 items-center gap-2 border-b border-border bg-surface px-3 py-1.5" data-testid="viewport-prompt-suggestion">
      <LightbulbIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle" title={text}>
        Suggested: {text}
      </span>
      <Button type="button" size="xs" variant="outline" onClick={onUse}>
        Use
      </Button>
      <Button type="button" size="xs" variant="ghost" onClick={onDismiss}>
        Dismiss
      </Button>
    </div>
  );
}
