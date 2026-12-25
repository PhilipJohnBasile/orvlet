import { useExperimentalWorkspaceTools } from "@/hooks/useSettingService.js";
import { CAREER_UNCERTAINTY_LABELS, type CareerSuggestion } from "@orvlet/shared/career-evidence";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { careerComponentSuggestion, type CareerComponent } from "./interactiveAnswerCareerModel.js";

// Career card (specs/career-evidence.md, "Suggestions from answers"). Read-only: the criteria,
// quotes, uncertainty and missing facts are what this answer claims. Review in a career workspace
// hands them to the workspace, where every entry waits for a human. Nothing here sends, submits or
// scores anyone.

export function AnswerCareer({ component }: { component: CareerComponent }) {
  const scope = useHtmlWidgetScope();
  const service = useOptionalBaseWorkspaceServices()?.careerService ?? null;
  const experimentalTools = useExperimentalWorkspaceTools();
  const canReview = experimentalTools &&
    service !== null &&
    scope?.workspacePath &&
    scope.responseKey &&
    isLocalAuthoringTarget({ workspaceIdentity: scope.workspaceIdentity, remoteSessionId: scope.workspaceRemoteSessionId ?? null });
  const suggestion: CareerSuggestion = careerComponentSuggestion(component);
  return (
    <div className="flex flex-col gap-3">
      <ul className="flex flex-col gap-2" aria-label="Job-related criteria" data-career-criteria={suggestion.listing.criteria.length}>
        {suggestion.listing.criteria.map((criterion) => (
          <li key={criterion.id} className="rounded-lg bg-surface p-2 text-ui-caption" data-career-criterion={criterion.id}>
            <span className="font-medium">{criterion.text}</span>
            <span className="block text-foreground-subtle">{criterion.kind === "required" ? "Required" : "Preferred"}</span>
          </li>
        ))}
      </ul>
      {suggestion.evidence.length ? (
        <ul className="flex flex-col gap-2" aria-label="Proposed evidence" data-career-evidence={suggestion.evidence.length}>
          {suggestion.evidence.map((entry) => {
            const source = suggestion.sources?.find((item) => item.id === entry.source);
            return (
              <li key={entry.id} className="rounded-lg bg-surface p-2 text-ui-caption" data-career-evidence-entry={entry.id} data-uncertainty={entry.uncertainty}>
                <span className="break-words">“{entry.quote}”</span>
                <span className="block text-foreground-subtle">
                  {source ? source.path : entry.source} · {CAREER_UNCERTAINTY_LABELS[entry.uncertainty]}
                </span>
                {entry.note ? <span className="block text-foreground-subtle">{entry.note}</span> : null}
              </li>
            );
          })}
        </ul>
      ) : null}
      {suggestion.missing?.length ? (
        <ul className="list-disc pl-4 text-ui-caption text-foreground-subtle" aria-label="Facts this answer could not find" data-career-missing={suggestion.missing.length}>
          {suggestion.missing.map((fact, index) => (
            <li key={index}>{fact}</li>
          ))}
        </ul>
      ) : null}
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {canReview ? (
          <Button
            size="sm"
            variant="secondary"
            data-testid="career-review"
            onClick={() =>
              requestProjectAuthoring({
                kind: "career-workspace",
                target: { workspacePath: scope.workspacePath!, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}) },
                suggestion: { title: component.title, value: suggestion },
              })
            }
          >
            Review in a career workspace
          </Button>
        ) : null}
        <span className="text-ui-xs text-foreground-subtle">
          Suggested by this answer. Every quote is checked against its file by the workspace; nothing is submitted, sent or decided here.
        </span>
      </div>
    </div>
  );
}
