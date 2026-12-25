// Reviewable skill suggestion (specs/skill-suggestions.md, "The suggestion card"). Nothing is
// written until the user presses Save skill.
import { useEffect, useMemo, useState } from "react";
import { Loader2, Sparkles } from "lucide-react";
import {
  diffLines,
  type SkillSuggestion,
  type SkillSuggestionScope,
  type SkillSuggestionState,
} from "@orvlet/shared";
import type { ISkillSuggestionService, ISkillsService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { refreshSharedSkillStoreForWorkspace } from "@/lib/skillStoreRefresh.js";
import { logger } from "@/logger.js";
import { errorText } from "@/project-authoring/projectAuthoringRequests.js";

export function useSkillSuggestionState(service: ISkillSuggestionService | null): SkillSuggestionState | null {
  const [state, setState] = useState<SkillSuggestionState | null>(null);
  useEffect(() => {
    if (!service) return;
    let disposed = false;
    const subscription = service.onDidChangeState((next) => !disposed && setState(next));
    void service
      .getState()
      .then((next) => !disposed && setState(next))
      .catch((error: unknown) => logger.warn("[skill-suggestions] could not read state", error));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service]);
  return state;
}

function SuggestionDiff({ before, after }: { before: string; after: string }) {
  const lines = useMemo(() => diffLines(before, after), [before, after]);
  return (
    <pre className="max-h-64 overflow-auto rounded-md border border-border bg-card py-1 font-mono text-ui-xs text-foreground" data-testid="skill-suggestion-diff">
      {lines.map((line, index) => (
        <div
          key={index}
          className={
            line.kind === "added"
              ? "bg-diff-added px-2 text-diff-added-foreground"
              : line.kind === "removed"
                ? "bg-diff-removed px-2 text-diff-removed-foreground"
                : "px-2"
          }
        >
          {line.kind === "added" ? "+ " : line.kind === "removed" ? "- " : "  "}
          {line.text}
        </div>
      ))}
    </pre>
  );
}

export function SkillSuggestionCard({
  service,
  skillsService,
  suggestion,
}: {
  service: ISkillSuggestionService;
  skillsService: ISkillsService | null;
  suggestion: SkillSuggestion;
}) {
  const [scope, setScope] = useState<SkillSuggestionScope>(suggestion.target.scope);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const path = scope === suggestion.target.scope ? suggestion.target.path : (suggestion.target.alternatePath ?? suggestion.target.path);

  const save = async () => {
    setBusy(true);
    try {
      const saved = await service.saveSuggestion({ suggestionId: suggestion.id, scope });
      toast(suggestion.action === "rules" ? `Rules added to ${saved.path}` : `Skill saved to ${saved.path}`);
      if (skillsService) {
        void refreshSharedSkillStoreForWorkspace({
          workspacePath: suggestion.workspacePath,
          workspaceIdentity: suggestion.workspaceIdentity ?? null,
          skillsService,
        }).catch((refreshError: unknown) => logger.warn("[skill-suggestions] skills refresh failed", refreshError));
      }
    } catch (saveError) {
      setError(errorText(saveError));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="mx-auto mb-2 w-full max-w-3xl space-y-2 rounded-lg border border-border bg-card px-3 py-2" data-testid="skill-suggestion-card">
      <div className="flex items-start gap-2">
        <Sparkles className="mt-0.5 size-3.5 shrink-0 text-brand" />
        <div className="min-w-0 flex-1">
          <div className="text-ui-sm font-medium text-foreground">
            {suggestion.action === "rules" ? (
              "Suggested project rules"
            ) : (
              <>
                {suggestion.action === "update" ? "Suggested update to skill" : "Suggested skill"}: <span className="font-mono">{suggestion.name}</span>
              </>
            )}
          </div>
          {suggestion.reason ? <div className="text-ui-xs text-foreground-subtle">{suggestion.reason}</div> : null}
          <div className="truncate font-mono text-ui-xs text-foreground-subtle" title={path}>
            {path}
          </div>
        </div>
      </div>
      <SuggestionDiff before={suggestion.target.existingContent ?? ""} after={suggestion.proposedContent} />
      {error ? <div className="text-ui-xs text-destructive">{error}</div> : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {suggestion.action === "create" && suggestion.target.alternatePath ? (
          <Select value={scope} onValueChange={(value) => setScope(value as SkillSuggestionScope)}>
            <SelectTrigger className="w-44" aria-label="Where to save the skill">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="project">This project</SelectItem>
              <SelectItem value="user">Your skills</SelectItem>
            </SelectContent>
          </Select>
        ) : null}
        <Button
          variant="outline"
          size="sm"
          disabled={busy}
          onClick={() =>
            void service.dismissSuggestion({ suggestionId: suggestion.id }).catch((dismissError: unknown) => setError(errorText(dismissError)))
          }
        >
          Dismiss
        </Button>
        <Button size="sm" disabled={busy} onClick={() => void save()} data-testid="skill-suggestion-save">
          {suggestion.action === "rules" ? "Add to AGENTS.md" : "Save skill"}
        </Button>
      </div>
    </div>
  );
}

export function SkillReviewIndicator({ service, taskId }: { service: ISkillSuggestionService; taskId: string }) {
  return (
    <div className="mx-auto mb-2 flex w-full max-w-3xl items-center gap-2 rounded-lg border border-border bg-card px-3 py-2" data-testid="skill-review-running">
      <Loader2 className="size-3.5 shrink-0 animate-spin text-foreground-subtle" />
      <span className="flex-1 text-ui-sm text-foreground-subtle">Looking for a reusable skill in this task…</span>
      <Button
        variant="ghost"
        size="sm"
        onClick={() =>
          void service.cancelReview({ taskId }).catch((error: unknown) => toast(`Could not cancel: ${errorText(error)}`, { variant: "warning" }))
        }
      >
        Cancel
      </Button>
    </div>
  );
}
