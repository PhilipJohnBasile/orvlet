/**
 * The agent editor's automatic compaction field (specs/agent-profiles.md, "Automatic
 * compaction"): this agent's own threshold, as a percentage ("60%") or tokens ("40000"). Empty
 * uses the global setting.
 */
import { useEffect, useState } from "react";
import {
  formatAgentAutoCompactThreshold,
  parseAgentAutoCompactThreshold,
  type AgentAutoCompactThreshold,
} from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";

export function SubagentAutoCompactField({
  value,
  onChange,
  onValidityChange,
}: {
  value: AgentAutoCompactThreshold | undefined;
  onChange: (value: AgentAutoCompactThreshold | undefined) => void;
  onValidityChange?: (valid: boolean) => void;
}) {
  const [text, setText] = useState(value ? formatAgentAutoCompactThreshold(value) : "");
  useEffect(() => {
    setText(value ? formatAgentAutoCompactThreshold(value) : "");
  }, [value?.kind, value?.value]);
  const trimmed = text.trim();
  const parsed = trimmed ? parseAgentAutoCompactThreshold(trimmed) : undefined;
  const invalid = trimmed.length > 0 && !parsed;
  return (
    <div
      className="space-y-2 rounded-lg border border-border bg-card px-3 py-2.5"
      data-testid="subagent-auto-compact-field"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <p className="text-ui-base font-medium text-foreground">Automatic compaction</p>
          <p className="text-ui-caption text-foreground-subtle">
            When this agent's context reaches this size it is summarized, only for this agent's runs. Enter a
            percentage of the model's usable context (60%) or a token count (40000). Leave empty to use the global
            setting.
          </p>
        </div>
        <Input
          size="lg"
          className="w-40 font-mono"
          aria-label="Automatic compaction threshold"
          data-testid="subagent-auto-compact-input"
          placeholder="Global setting"
          value={text}
          aria-invalid={invalid}
          onChange={(event) => {
            const next = event.target.value;
            setText(next);
            const nextTrimmed = next.trim();
            const nextParsed = nextTrimmed ? parseAgentAutoCompactThreshold(nextTrimmed) : undefined;
            onValidityChange?.(nextTrimmed.length === 0 || Boolean(nextParsed));
            if (nextTrimmed.length === 0) onChange(undefined);
            else if (nextParsed) onChange(nextParsed);
          }}
        />
      </div>
      {invalid ? (
        <p className="text-ui-base text-destructive">
          Use a percentage from 1% to 100% or a whole number of tokens from 1000.
        </p>
      ) : null}
    </div>
  );
}
