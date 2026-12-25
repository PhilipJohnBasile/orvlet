import { PLAN_ITEM_KIND_LABELS } from "@orvlet/shared/learning-plans";
import { Button } from "@/components/ui/button.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { isLocalAuthoringTarget, requestProjectAuthoring } from "@/project-authoring/projectAuthoringRequests.js";
import { useHtmlWidgetScope } from "./HtmlWidgetBlock.js";
import { planComponentSuggestion, type PlanComponent } from "./interactiveAnswerPlanModel.js";

// Plan card (specs/guided-study.md, "Learning plans"). Read-only: dates and sources are what the
// answer claims; the planner keeps them as unreviewed suggestions until the user accepts each one.

const DATE_STATE_TEXT = { confirmed: "confirmed", unverified: "not verified", unavailable: "date unavailable" } as const;

export function AnswerPlan({ component }: { component: PlanComponent }) {
  const scope = useHtmlWidgetScope();
  const service = useOptionalBaseWorkspaceServices()?.learningService ?? null;
  const canReview =
    service !== null &&
    scope?.workspacePath &&
    scope.responseKey &&
    isLocalAuthoringTarget({ workspaceIdentity: scope.workspaceIdentity, remoteSessionId: scope.workspaceRemoteSessionId ?? null });
  const targetName = (id?: string) => component.targets?.find((target) => target.id === id)?.name;
  return (
    <div className="flex flex-col gap-3">
      {component.goals?.length ? (
        <ul className="list-disc pl-4 text-ui-caption" aria-label="Goals">
          {component.goals.map((goal, index) => (
            <li key={index}>{goal}</li>
          ))}
        </ul>
      ) : null}
      <ul className="flex flex-col gap-2" aria-label="Suggested items" data-plan-items={component.items.length}>
        {component.items.map((item) => (
          <li key={item.id} className="rounded-lg bg-surface p-2 text-ui-caption" data-plan-item={item.id} data-date-state={item.dateState}>
            <span className="font-medium">{item.title}</span>
            <span className="block text-foreground-subtle">
              {PLAN_ITEM_KIND_LABELS[item.kind]}
              {targetName(item.target) ? ` · ${targetName(item.target)}` : ""}
              {item.due ? ` · ${item.due}` : ""} · {DATE_STATE_TEXT[item.dateState]}
              {item.source ? ` · source: ${item.source.label}, checked ${item.source.checkedOn}` : " · no source"}
            </span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        {canReview ? (
          <Button
            size="sm"
            variant="secondary"
            onClick={() =>
              requestProjectAuthoring({
                kind: "learning-plans",
                target: { workspacePath: scope.workspacePath!, ...(scope.workspaceIdentity ? { workspaceIdentity: scope.workspaceIdentity } : {}) },
                suggestion: { title: component.title, value: planComponentSuggestion(component) },
              })
            }
          >
            Review in a learning plan
          </Button>
        ) : null}
        <span className="text-ui-xs text-foreground-subtle">Suggested by this answer. Check dates with their source; nothing is submitted or added to a calendar.</span>
      </div>
    </div>
  );
}
