// The task's menu of what an external agent reports (specs/external-agents.md, "Session options", row 3095):
// models, modes, reasoning effort, approval mode. The user's choice goes to the agent through the task command
// and is saved with the task's binding; a change the agent announces updates the list live.
import { useState } from "react";
import type { ExternalAgentOptionView } from "@orvlet/shared/external-agents";
import { Button } from "@/components/ui/button.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function ExternalAgentOptionsBar({
  title,
  options,
  disabled,
  busy,
  error,
  onSelect,
  onRestart,
}: {
  title: string;
  options: readonly ExternalAgentOptionView[];
  disabled?: boolean;
  busy?: boolean;
  error?: string | undefined;
  onSelect(optionId: string, value: string): Promise<void> | void;
  onRestart?: () => Promise<void> | void;
}) {
  const [custom, setCustom] = useState<Record<string, string>>({});
  if (options.length === 0) return null;
  return (
    <div className="flex flex-wrap items-center gap-3 border-b border-border px-3 py-2 text-ui-sm" data-testid="external-agent-options" aria-label={`${title} options`}>
      {options.map((option) => (
        <label key={option.id} className="flex items-center gap-2" data-testid={`external-agent-option-${option.id}`}>
          <span className="text-foreground-subtle">{option.name}</span>
          <Select disabled={disabled || busy} value={toSelectValue(option.values.some((value) => value.id === option.currentValue) ? option.currentValue : "")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); void onSelect(option.id, nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label={`${title} ${option.name}`} data-testid={`external-agent-option-select-${option.id}`}>
<SelectValue />
</SelectTrigger>
<SelectContent>
            {option.values.some((value) => value.id === option.currentValue) ? null : (
              <SelectItem value={SELECT_EMPTY_VALUE} disabled>{option.currentValue || `Choose ${option.name.toLowerCase()}`}</SelectItem>
            )}
            {option.values.map((value) => (
              <SelectItem value={value.id} key={value.id}>{value.name}</SelectItem>
            ))}
          </SelectContent>
</Select>
          {option.allowCustom && option.category === "model" ? (
            <span className="flex items-center gap-1">
              <input
                className="w-44 rounded border border-border bg-background px-2 py-1 text-ui-sm"
                placeholder="Custom model ID"
                aria-label={`${title} custom model ID`}
                value={custom[option.id] ?? ""}
                disabled={disabled || busy}
                onChange={(event) => setCustom({ ...custom, [option.id]: event.target.value })}
                data-testid={`external-agent-option-custom-${option.id}`}
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={disabled || busy || !(custom[option.id] ?? "").trim()}
                onClick={() => void onSelect(option.id, (custom[option.id] ?? "").trim())}
                data-testid={`external-agent-option-custom-use-${option.id}`}
              >
                Use
              </Button>
            </span>
          ) : null}
        </label>
      ))}
      {onRestart ? (
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={disabled || busy}
          onClick={() => void onRestart()}
          data-testid="external-agent-restart-session"
        >
          Restart session
        </Button>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
