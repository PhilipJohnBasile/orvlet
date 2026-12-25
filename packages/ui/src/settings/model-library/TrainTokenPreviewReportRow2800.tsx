/** The validated token preview as text, a flagged-sample list and one highlighted sample (row 2800). */
import { describeTokenPreview, type TokenPreview } from "@orvlet/shared/train-and-export";

const n = (value: number) => value.toLocaleString("en-US");

export function TokenPreviewReport({ preview }: { preview: TokenPreview }) {
  const flagged = preview.rows.filter((row) => row.truncated || row.noTrainedTokens);
  return (
    <div className="space-y-2 text-ui-sm" data-testid="train-token-preview-report">
      <p data-testid="token-preview-summary">
        {n(preview.samples)} samples, {n(preview.totalTokens)} tokens. {describeTokenPreview(preview)}
      </p>
      <p className="text-foreground-subtle" data-testid="token-preview-truncation">
        {preview.truncatedSamples === 0
          ? `No sample is longer than the ${n(preview.maxSequenceLength)}-token limit (longest ${n(preview.longestSampleTokens)}).`
          : `${n(preview.truncatedSamples)} samples are cut at ${n(preview.maxSequenceLength)} tokens; ${n(preview.droppedTokens)} tokens are dropped (longest ${n(preview.longestSampleTokens)}).`}
        {preview.samplesWithoutTrainedTokens > 0 ? ` ${n(preview.samplesWithoutTrainedTokens)} samples keep no trained token and training would refuse them.` : ""}
      </p>
      {preview.packedSequences !== null ? (
        <p className="text-foreground-subtle" data-testid="token-preview-packing">
          Packing builds {n(preview.packedSequences)} sequences of up to {n(preview.maxSequenceLength)} tokens.
        </p>
      ) : null}
      {flagged.length > 0 ? (
        <ul className="max-h-40 space-y-1 overflow-y-auto" data-testid="token-preview-flagged">
          {flagged.slice(0, 50).map((row) => (
            <li key={row.index} className="rounded bg-warning/10 px-2 py-1 text-ui-xs">
              Sample {n(row.index + 1)}: {n(row.tokens)} tokens
              {row.truncated ? `, cut to ${n(row.keptTokens)} (${n(row.droppedTokens)} dropped)` : ""}
              {row.noTrainedTokens ? ", nothing left to train on" : `, ${n(row.trainedTokens)} trained`}
            </li>
          ))}
        </ul>
      ) : null}
      {preview.views.map((view) => (
        <div key={view.index} data-testid="token-preview-view">
          <div className="text-ui-xs text-foreground-subtle">
            Sample {n(view.index + 1)}, first {n(view.shownTokens)} of {n(view.totalTokens)} tokens. Highlighted tokens are trained on.
          </div>
          <div className="max-h-32 overflow-y-auto whitespace-pre-wrap break-words rounded border border-border p-2 font-mono text-ui-xs">
            {view.tokens.map((token, position) => (
              <span key={position} data-trained={token.trained} className={token.trained ? "bg-primary/20" : "text-foreground-subtle"}>{token.text}</span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
