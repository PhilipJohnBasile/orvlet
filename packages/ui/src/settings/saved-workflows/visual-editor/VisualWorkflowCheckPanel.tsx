// "Check with the workflow compiler" for the visual workflow editor (specs/visual-workflow-editor.md):
// the analyzer's diagnostics and the confirmation graph the run dialog will show.
import { useMemo, useState } from "react";
import type { OrvletWorkflowsCheckResult } from "@orvlet/shared";
import { CodeBlock } from "@/components/ai-elements/code-block.js";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import { buildWorkflowTimeline } from "@/components/workflow-timeline/timeline-model.js";
import { WorkflowTimeline } from "@/components/workflow-timeline/WorkflowTimeline.js";
import { TID_VISUAL_WORKFLOW_CHECK } from "@/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.js";

type Translate = (id: string, values?: Record<string, string | number>) => string;

export function VisualWorkflowCheckPanel({
  script,
  check,
  checking,
  runCheck,
  t,
}: {
  script: string | null;
  check: OrvletWorkflowsCheckResult | null;
  checking: boolean;
  runCheck: () => Promise<void>;
  t: Translate;
}) {
  const [showScript, setShowScript] = useState(false);
  const timeline = useMemo(() => {
    const causality = check?.display.causalityGraph;
    return causality !== undefined && causality.steps.length > 0 ? buildWorkflowTimeline(causality, undefined) : undefined;
  }, [check]);
  return (
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            data-testid={TID_VISUAL_WORKFLOW_CHECK}
            disabled={script === null || checking}
            onClick={() => void runCheck()}
          >
            {checking ? t("visualWorkflow.checking") : t("visualWorkflow.check")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={script === null} onClick={() => setShowScript((value) => !value)}>
            {showScript ? t("visualWorkflow.script.hide") : t("visualWorkflow.script.show")}
          </Button>
        </div>
        {check !== null ? (
          <div className="flex flex-col gap-2 rounded-lg border border-border p-3" data-check-ok={check.ok ? "true" : "false"}>
            <p className={cn("text-ui-sm", check.ok ? "text-foreground-subtle" : "text-destructive")}>
              {check.ok ? t("visualWorkflow.check.ok") : t(`visualWorkflow.check.failed.${check.display.errorCount === 1 ? "one" : "other"}`, { count: check.display.errorCount })}
            </p>
            {check.display.diagnostics.map((diagnostic, index) => (
              <code key={index} className="block font-mono text-ui-sm text-destructive">
                {`${diagnostic.line}:${diagnostic.column} TS${diagnostic.code} ${diagnostic.message}`}
              </code>
            ))}
            {timeline !== undefined ? <WorkflowTimeline className="py-1" model={timeline} /> : null}
          </div>
        ) : null}
        {showScript && script !== null ? (
          <div className="max-h-[360px] overflow-auto rounded-lg border border-border">
            <CodeBlock code={script} language="typescript" />
          </div>
        ) : null}
      </section>
  );
}
