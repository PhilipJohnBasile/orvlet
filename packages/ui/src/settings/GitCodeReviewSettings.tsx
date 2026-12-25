// Settings → Git → Code review (specs/multi-agent-commands.md, "Review delivery"): how /review runs
// and its optional model. Stored in `gitWorkflow`; the window's composer reads it when /review is sent.
import { useEffect, useState } from "react";
import { parseReviewModelRef, type GitWorkflowSettings, type ReviewDeliverySetting } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function GitCodeReviewSettings({
  stored,
  saving,
  save,
}: {
  stored: GitWorkflowSettings;
  saving: boolean;
  save: (patch: Partial<GitWorkflowSettings>, message: string) => Promise<void>;
}) {
  const [reviewModel, setReviewModel] = useState("");
  useEffect(() => {
    setReviewModel(stored.reviewModel ?? "");
  }, [stored.reviewModel]);
  return (
    <SettingsSubsection
      title="Code review"
      description="How /review runs. The Review dialog uses a read-only reviewer; a turn or a separate task uses the agent with your tools and approvals, told not to change files. --parallel and --models always use the dialog."
    >
      <SettingsRow
        label="Run /review"
        description="In the Review dialog (default), as a turn in the current task (inline), or as a separate review task in the same project (detached)."
        control={
          <Select
            value={stored.reviewDelivery ?? "dialog"}
            disabled={saving}
            onValueChange={(value) =>
              void save(
                { reviewDelivery: value as ReviewDeliverySetting },
                value === "inline" ? "/review runs as a turn in the task." : value === "detached" ? "/review starts a separate review task." : "/review opens the Review dialog.",
              )
            }
          >
            <SelectTrigger size="lg" className="w-56 justify-between" aria-label="Run /review" data-testid="settings-git-review-delivery">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="dialog">In the Review dialog</SelectItem>
              <SelectItem value="inline">Inline, in the current task</SelectItem>
              <SelectItem value="detached">Detached, in a new task</SelectItem>
            </SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Review model"
        description={
          reviewModel.trim() && !parseReviewModelRef(reviewModel)
            ? "Write it as provider/model, for example ollama/qwen3-coder."
            : "provider/model used by /review, also when it differs from the task's model (an inline review uses it for that turn only). Empty uses the reviewer's usual model. It must be a configured, enabled model."
        }
        control={
          <div className="flex items-center gap-1.5">
            <Input
              aria-label="Review model"
              className="w-56"
              value={reviewModel}
              placeholder="Usual reviewer model"
              data-testid="settings-git-review-model"
              onChange={(event) => setReviewModel(event.target.value)}
            />
            <Button
              type="button"
              size="sm"
              disabled={saving || reviewModel.trim() === (stored.reviewModel ?? "") || Boolean(reviewModel.trim() && !parseReviewModelRef(reviewModel))}
              data-testid="settings-git-review-model-save"
              onClick={() => void save({ reviewModel: reviewModel.trim() }, reviewModel.trim() ? "Saved the review model." : "/review uses the usual reviewer model.")}
            >
              Save
            </Button>
          </div>
        }
      />
    </SettingsSubsection>
  );
}
