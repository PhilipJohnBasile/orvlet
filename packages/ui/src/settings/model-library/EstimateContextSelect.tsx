/**
 * Model library → Estimate at: the context the memory estimates assume (specs/orvlet-engine.md,
 * "Memory estimate").
 */
import { cn } from "@/components/lib/utils.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { ESTIMATE_CONTEXT_CHOICES, estimateContextLabel, formatTokens, type EstimateContext } from "./modelLibraryShared.js";

function shortContextValue(choice: EstimateContext): string {
  if (choice === "full") return "Full context";
  if (choice === "serving") return "Serving context";
  return `${formatTokens(choice)} context`;
}

export function EstimateContextSelect({
  value,
  onChange,
  className,
}: {
  value: EstimateContext;
  onChange: (context: EstimateContext) => void;
  className?: string;
}) {
  return (
    <label className={cn("flex min-w-0 max-w-full flex-wrap items-center gap-2 text-ui-sm text-foreground-subtle", className)}>
      <span className="sr-only">Estimate at</span>
      <Select
        value={String(value)}
        onValueChange={(next) => onChange(next === "full" || next === "serving" ? next : Number(next))}
      >
        <SelectTrigger variant="outline" aria-label="Memory estimate context" className="w-auto shrink-0 max-w-full" data-testid="model-library-estimate-context">
          <span className="inline-flex items-center gap-1 whitespace-nowrap">
            <span className="text-foreground-subtle">Memory:</span>
            <span className="text-foreground">{shortContextValue(value)}</span>
            <span className="sr-only">
              <SelectValue />
            </span>
          </span>
        </SelectTrigger>
        <SelectContent>
          {ESTIMATE_CONTEXT_CHOICES.map((choice) => (
            <SelectItem key={String(choice)} value={String(choice)}>
              {estimateContextLabel(choice)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </label>
  );
}
