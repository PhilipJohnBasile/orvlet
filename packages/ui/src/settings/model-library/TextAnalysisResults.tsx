import type { OrvletTextPredictionResult } from "@orvlet/shared/orvlet-engine-bert-tasks";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";

export function TextAnalysisResults({ result }: { result: OrvletTextPredictionResult }) {
  return (
    <section
      className="min-w-0 space-y-3"
      aria-label="Text prediction results"
      data-testid="text-analysis-results"
    >
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-ui-base font-medium text-foreground">Predictions</h4>
        <p className="text-ui-xs text-foreground-subtle">
          {result.usage.prompt_tokens} input tokens · {(result.elapsedMs / 1000).toFixed(2)} s
        </p>
      </div>
      {result.task === "fill-mask" ? (
        result.predictions.map((mask, index) => (
          <SettingsGroupCard key={mask.position}>
            <div className="space-y-2 p-4">
              <p className="text-ui-sm font-medium text-foreground">
                Mask {index + 1} · token position {mask.position}
              </p>
              <ol className="space-y-3">
                {mask.candidates.map((word) => (
                  <li
                    key={word.token_id}
                    className="min-w-0 space-y-1"
                    data-token-id={word.token_id}
                    data-logit={word.logit}
                    data-probability={word.probability}
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="break-all font-mono text-ui-sm font-medium text-foreground">
                        {word.token}
                      </span>
                      <span className="text-ui-sm tabular-nums text-foreground-subtle">
                        {(word.probability * 100).toFixed(3)}% · logit {word.logit.toFixed(5)}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap break-words text-ui-sm text-foreground-subtle">
                      {word.text}
                    </p>
                  </li>
                ))}
              </ol>
            </div>
          </SettingsGroupCard>
        ))
      ) : result.task === "detect-replaced" ? (
        <SettingsGroupCard>
          <ol
            className="max-h-96 space-y-3 overflow-y-auto p-4"
            aria-label="Token replacement scores"
          >
            {result.predictions.map((item) => (
              <li
                key={item.position}
                className="flex flex-wrap items-center justify-between gap-2"
                data-token-position={item.position}
                data-token-id={item.token_id}
                data-logit={item.logit}
                data-probability={item.probability}
              >
                <span className="min-w-0 break-all text-ui-sm text-foreground">
                  {item.position} · <span className="font-mono">{item.token}</span>
                  {item.special ? " · special token" : ""}
                </span>
                <span className="text-ui-sm tabular-nums text-foreground-subtle">
                  {(item.probability * 100).toFixed(3)}% replaced · logit {item.logit.toFixed(5)}
                </span>
              </li>
            ))}
          </ol>
        </SettingsGroupCard>
      ) : (
        <SettingsGroupCard>
          <ol className="space-y-3 p-4">
            {result.predictions.map((item) => (
              <li
                key={item.index}
                className="flex flex-wrap items-center justify-between gap-2"
                data-label-index={item.index}
                data-logit={item.logit}
                data-probability={item.probability}
              >
                <span className="min-w-0 break-words text-ui-sm font-medium text-foreground">
                  {result.task === "classify"
                    ? item.label
                    : item.label === "IsNext"
                      ? "Second sentence follows"
                      : "Second sentence does not follow"}
                </span>
                <span className="text-ui-sm tabular-nums text-foreground-subtle">
                  {(item.probability * 100).toFixed(3)}% · logit {item.logit.toFixed(5)}
                </span>
              </li>
            ))}
          </ol>
        </SettingsGroupCard>
      )}
      <p className="text-ui-xs text-foreground-subtle">
        {result.task === "fill-mask"
          ? "Word probabilities cover the model’s full vocabulary. Raw logits are shown separately."
          : result.task === "classify"
            ? result.classification_mode === "multi-label"
              ? "Each label is scored independently; probabilities do not need to sum to 100%. Raw logits are shown separately."
              : "The label probabilities sum to 100%. Raw logits are shown separately."
            : result.task === "detect-replaced"
              ? "Each token is scored independently, including the marked special tokens. Scores do not sum to 100%."
              : "The two sentence-relationship probabilities sum to 100%. Raw logits are shown separately."}
      </p>
    </section>
  );
}
