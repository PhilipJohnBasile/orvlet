// Context size of a running task (specs/composer-controls.md, "Context size of a running task", row 2624): a small menu
// that caps how many tokens of context this task may use. It works while the task is running; the next model step uses
// the new size and the transcript is kept. "Model default" returns to the model's own window.
import { Gauge } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { toast } from "@/components/ui/toast.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export const CONTEXT_LIMIT_CHOICES: readonly number[] = [4096, 8192, 16384, 32768, 65536, 131072, 262144];
const DEFAULT_VALUE = "default";

export function formatContextLimit(tokens: number): string {
  return tokens >= 1024 && tokens % 1024 === 0 ? `${tokens / 1024}K tokens` : `${tokens.toLocaleString("en-US")} tokens`;
}

export function V4ComposerContextLimit({
  limit,
  modelWindow,
  disabled,
  onChange,
}: {
  /** The limit set for this task, or undefined for the model's own window. */
  limit: number | undefined;
  /** The model's own window when known; limits at or above it are not offered. */
  modelWindow?: number | null;
  disabled: boolean;
  onChange: (tokens: number | null) => Promise<void>;
}) {
  const choices = CONTEXT_LIMIT_CHOICES.filter((tokens) => !modelWindow || tokens < modelWindow || tokens === limit);
  const value = limit === undefined ? DEFAULT_VALUE : String(limit);
  const label = limit === undefined ? "Model default" : formatContextLimit(limit);
  return (
    <Select
      value={value}
      disabled={disabled}
      onValueChange={(next) =>
        void onChange(next === DEFAULT_VALUE ? null : Number(next)).catch((error: unknown) =>
          toast(error instanceof Error ? error.message : "Could not change the context size.", { variant: "warning" }),
        )
      }
    >
      <SelectTrigger
        variant="ghost"
        size="default"
        className={cn("h-7 w-auto gap-1 rounded-lg text-ui-sm text-foreground-subtle [&>svg:last-child]:hidden", limit === undefined ? "w-7 justify-center px-0" : "px-2")}
        aria-label="Context size"
        title={`Context size: ${label}. Limits how much of the conversation this task keeps in context; the next request uses it, also while the task is running. The transcript is kept.`}
        data-testid="v4-composer-context-limit"
        data-context-limit={limit ?? ""}
      >
        <Gauge className="size-3.5 shrink-0" aria-hidden="true" />
        <span className={cn("whitespace-nowrap", limit === undefined && "sr-only")}>
          <SelectValue>{label}</SelectValue>
        </span>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value={DEFAULT_VALUE}>Model default</SelectItem>
        {choices.map((tokens) => (
          <SelectItem key={tokens} value={String(tokens)} data-testid={`context-limit-${tokens}`}>
            {formatContextLimit(tokens)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
