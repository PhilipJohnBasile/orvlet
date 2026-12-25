import type { OrvletT5GenerationResult } from "@orvlet/shared/orvlet-engine-t5-tasks";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function T5TextResults({ result }: { result: OrvletT5GenerationResult }) {
  const policy = result.generation_policy;
  return (
    <SettingsGroupCard>
      <div className="min-w-0 space-y-3 p-4" data-testid="t5-text-results" aria-live="polite">
        <h4 className="text-ui-base font-semibold text-foreground">Generated text</h4>
        <p
          className="whitespace-pre-wrap break-words text-ui-base text-foreground"
          data-testid="t5-text-output"
        >
          {result.text || "The original model returned no visible text."}
        </p>
        <p className="text-ui-sm text-foreground-subtle" data-testid="t5-text-usage">
          {result.usage.input_tokens} input tokens · {result.usage.output_tokens} output tokens ·{" "}
          {result.finish_reason === "eos" ? "Model finished" : "Original length limit reached"}
        </p>
        <details className="space-y-2 text-ui-sm text-foreground-subtle">
          <summary className="cursor-pointer text-foreground">Original model settings</summary>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1">
            <dt>Task</dt>
            <dd className="break-all">{result.task ?? "Checkpoint default"}</dd>
            <dt>Maximum length</dt>
            <dd>{policy.max_length} tokens, including decoder start</dd>
            <dt>Minimum length</dt>
            <dd>{policy.min_length}</dd>
            <dt>Search</dt>
            <dd>{policy.num_beams === 1 ? "Greedy" : "Four beams"}</dd>
            <dt>Early stopping</dt>
            <dd>{policy.early_stopping ? "On" : "Off"}</dd>
            <dt>Length penalty</dt>
            <dd>{policy.length_penalty}</dd>
            <dt>No-repeat ngram</dt>
            <dd>{policy.no_repeat_ngram_size || "Off"}</dd>
          </dl>
          <p className="text-ui-xs">
            Output counts exclude decoder start and include EOS when present.
          </p>
        </details>
        <details className="space-y-2 text-ui-sm text-foreground-subtle">
          <summary className="cursor-pointer">Original token IDs</summary>
          <p className="break-all font-mono text-ui-sm">{result.token_ids.join(" ")}</p>
        </details>
      </div>
    </SettingsGroupCard>
  );
}
