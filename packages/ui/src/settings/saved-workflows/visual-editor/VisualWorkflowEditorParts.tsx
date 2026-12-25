// Toolbar and problem list of the visual workflow editor (specs/visual-workflow-editor.md).
import type { VisualWorkflowGraphIssue, VisualWorkflowGraphNodeKind } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { TID_VISUAL_WORKFLOW_ISSUES } from "@/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.js";

type Translate = (id: string, values?: Record<string, string | number>) => string;

export function VisualWorkflowAddStepBar({
  addNode,
  t,
}: {
  addNode: (kind: VisualWorkflowGraphNodeKind) => void;
  t: Translate;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button type="button" variant="outline" size="sm" onClick={() => addNode("agent")}>
        {t("visualWorkflow.add.agent")}
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={() => addNode("command")}>
        {t("visualWorkflow.add.command")}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="visual-workflow-add-gate"
        onClick={() => addNode("gate")}
      >
        {t("visualWorkflow.add.gate")}
      </Button>
      <Button type="button" variant="outline" size="sm" onClick={() => addNode("branch")}>
        {t("visualWorkflow.add.branch")}
      </Button>
      <Button
        type="button"
        variant="outline"
        size="sm"
        data-testid="visual-workflow-add-guardrail"
        onClick={() => addNode("guardrail")}
      >
        {t("visualWorkflow.add.guardrail")}
      </Button>
      <span className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.connectHint")}</span>
    </div>
  );
}

export function VisualWorkflowIssuesList({ issues, t }: { issues: readonly VisualWorkflowGraphIssue[]; t: Translate }) {
  return (
    <div data-testid={TID_VISUAL_WORKFLOW_ISSUES} className="flex flex-col gap-1">
      {issues.length === 0 ? (
        <p className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.issues.none")}</p>
      ) : (
        <>
          <h3 className="text-ui-base font-medium text-destructive">
            {t(`visualWorkflow.issues.title.${issues.length === 1 ? "one" : "other"}`, { count: issues.length })}
          </h3>
          <ul className="list-disc pl-5 text-ui-sm text-destructive">
            {issues.map((issue, index) => (
              <li key={`${issue.code}-${index}`} data-issue-code={issue.code}>
                {issue.message}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}
