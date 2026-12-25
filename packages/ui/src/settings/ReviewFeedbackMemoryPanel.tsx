// Settings → Memory → Learn from pull request reviews (row 1714; specs/review-feedback-memory.md):
// the user names a pull request of the active project, the Local Host reads its resolved review
// threads and binds each to the definition it addressed, and only the comments the user keeps are
// saved as project memories. This panel keeps only the last preview it read.
import { useState } from "react";
import type { ReviewFeedbackPreview } from "@orvlet/shared";
import type { IMemoryService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

export type ReviewFeedbackMemoryService = Pick<IMemoryService, "previewReviewFeedback" | "saveReviewFeedback">;

const message = (error: unknown) => (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");

export function ReviewFeedbackMemoryPanel({
  service,
  target,
  onSaved,
}: {
  service: ReviewFeedbackMemoryService;
  target: { workspacePath: string; workspaceIdentity?: string };
  onSaved?: () => void;
}) {
  const [number, setNumber] = useState("");
  const [preview, setPreview] = useState<ReviewFeedbackPreview | null>(null);
  const [keep, setKeep] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const read = async () => {
    const pullRequest = Number(number.trim().replace(/^#/u, ""));
    if (!Number.isSafeInteger(pullRequest) || pullRequest <= 0) {
      setError("Enter a pull request number.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const next = await service.previewReviewFeedback({ ...target, pullRequest });
      setPreview(next);
      setKeep(next.bindings.map((binding) => binding.commentId));
    } catch (nextError) {
      setPreview(null);
      setError(message(nextError));
    } finally {
      setBusy(false);
    }
  };

  const save = async () => {
    if (!preview) return;
    const bindings = preview.bindings.filter((binding) => keep.includes(binding.commentId));
    setBusy(true);
    try {
      const result = await service.saveReviewFeedback({ ...target, bindings });
      toast(result.message);
      setPreview(null);
      onSaved?.();
    } catch (nextError) {
      setError(message(nextError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsSubsection
      title="Learn from pull request reviews"
      description="Save resolved review comments of a pull request of this project as project memories. Each is bound to the commit and the definition it addressed and is recalled only while that definition is unchanged; every recall names the comment, the commit and the match. Nothing is read until you ask, and nothing is saved until you choose."
    >
      <div className="flex flex-wrap items-center gap-2" data-testid="review-feedback-memory">
        <Input
          value={number}
          onChange={(event) => setNumber(event.target.value)}
          placeholder="Pull request number"
          aria-label="Pull request number"
          className="w-48"
          data-testid="review-feedback-pr"
        />
        <Button type="button" variant="outline" size="sm" disabled={busy || !number.trim()} onClick={() => void read()} data-testid="review-feedback-read">
          Read resolved comments
        </Button>
      </div>
      {error ? <p className="text-ui-sm text-destructive" data-testid="review-feedback-error">{error}</p> : null}
      {preview ? (
        <div className="flex flex-col gap-2" data-testid="review-feedback-preview">
          <p className="text-ui-sm text-foreground">
            {preview.repository}#{preview.pullRequest}
            {preview.title ? ` · ${preview.title}` : ""} · head {preview.headCommit.slice(0, 12)} · {preview.bindings.length} resolved{" "}
            {preview.bindings.length === 1 ? "comment" : "comments"} can be saved
            {preview.unresolvedThreads > 0 ? `, ${preview.unresolvedThreads} unresolved ${preview.unresolvedThreads === 1 ? "thread is" : "threads are"} never used` : ""}.
          </p>
          <ul className="flex flex-col gap-1.5">
            {preview.bindings.map((binding) => (
              <li key={binding.commentId} className="flex min-w-0 items-start gap-2">
                <Checkbox
                  checked={keep.includes(binding.commentId)}
                  aria-label={`Save the comment by ${binding.author} on ${binding.symbol.name}`}
                  onCheckedChange={(checked) => setKeep((current) => (checked ? [...current, binding.commentId] : current.filter((id) => id !== binding.commentId)))}
                />
                <div className="min-w-0 text-ui-sm">
                  <p className="font-mono text-foreground">
                    {binding.symbol.name} · {binding.path}:{binding.symbol.startLine}
                  </p>
                  <p className="text-foreground">{binding.body}</p>
                  <p className="text-foreground-subtle">
                    {binding.author}
                    {binding.resolvedBy ? `, resolved by ${binding.resolvedBy}` : ""} · bound at {binding.commit.slice(0, 12)}
                  </p>
                </div>
              </li>
            ))}
          </ul>
          {preview.skipped.length > 0 ? (
            <details className="text-ui-sm">
              <summary className="cursor-pointer text-foreground-subtle">{preview.skipped.length} resolved {preview.skipped.length === 1 ? "comment" : "comments"} cannot be saved</summary>
              <ul className="mt-1 flex flex-col gap-0.5">
                {preview.skipped.map((item, index) => (
                  <li key={`${item.url ?? item.path}:${index}`} className="text-foreground">
                    {item.path ? `${item.path}: ` : ""}
                    {item.reason}
                  </li>
                ))}
              </ul>
            </details>
          ) : null}
          <div className="flex gap-2">
            <Button type="button" size="sm" disabled={busy || keep.length === 0} onClick={() => void save()} data-testid="review-feedback-save">
              Save {keep.length} as project {keep.length === 1 ? "memory" : "memories"}
            </Button>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => setPreview(null)}>
              Cancel
            </Button>
          </div>
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
