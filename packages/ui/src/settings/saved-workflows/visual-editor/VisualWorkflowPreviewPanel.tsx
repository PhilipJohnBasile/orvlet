// Sample-input preview of the visual workflow editor (specs/visual-workflow-editor.md). Nothing runs.
import type { Dispatch, SetStateAction } from "react";
import type { VisualWorkflowGraph, VisualWorkflowGraphPreviewStep } from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { cn } from "@/components/lib/utils.js";
import { fieldClass } from "@/settings/saved-workflows/visual-editor/VisualWorkflowInspector.js";
import { TID_VISUAL_WORKFLOW_PREVIEW } from "@/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.js";

type Translate = (id: string, values?: Record<string, string | number>) => string;

export function VisualWorkflowPreviewPanel({
  graph,
  preview,
  argNames,
  previewArgs,
  setPreviewArgs,
  outcomes,
  setOutcomes,
  summaries,
  setSummaries,
  t,
}: {
  graph: VisualWorkflowGraph;
  preview: VisualWorkflowGraphPreviewStep[] | null;
  argNames: readonly string[];
  previewArgs: Record<string, string>;
  setPreviewArgs: Dispatch<SetStateAction<Record<string, string>>>;
  outcomes: Record<string, boolean>;
  setOutcomes: Dispatch<SetStateAction<Record<string, boolean>>>;
  summaries: Record<string, string>;
  setSummaries: Dispatch<SetStateAction<Record<string, string>>>;
  t: Translate;
}) {
  const hasGuardrail = graph.nodes.some((node) => node.kind === "guardrail");
  return (
    <>
      {preview !== null ? (
        <section data-testid={TID_VISUAL_WORKFLOW_PREVIEW} className="flex flex-col gap-3 rounded-lg border border-border p-3">
          <div className="flex flex-col gap-1">
            <h3 className="text-ui-base font-medium">{t("visualWorkflow.preview.title")}</h3>
            <p className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.preview.note")}</p>
          </div>
          <div className="flex flex-wrap gap-4">
            {argNames.map((arg) => (
              <div key={arg} className={fieldClass}>
                <Label htmlFor={`visual-workflow-preview-arg-${arg}`}>{t("visualWorkflow.preview.arg", { name: arg })}</Label>
                <Input
                  id={`visual-workflow-preview-arg-${arg}`}
                  value={previewArgs[arg] ?? ""}
                  onChange={(event) => setPreviewArgs((current) => ({ ...current, [arg]: event.target.value }))}
                />
              </div>
            ))}
            {graph.nodes
              .filter((node) => node.kind === "agent" || node.kind === "command")
              .map((node) => (
                <label key={node.id} className="flex items-center gap-2 text-ui-sm">
                  <Checkbox
                    checked={outcomes[node.id] ?? true}
                    onCheckedChange={(checked) =>
                      setOutcomes((current) => ({ ...current, [node.id]: checked === true }))
                    }
                    aria-label={t("visualWorkflow.preview.succeeds", { title: node.title })}
                  />
                  {t("visualWorkflow.preview.succeeds", { title: node.title })}
                </label>
              ))}
          </div>
          {hasGuardrail ? (
            <div className="flex flex-col gap-2">
              <p className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.preview.summariesNote")}</p>
              <div className="flex flex-wrap gap-4">
                {graph.nodes
                  .filter((node) => node.kind === "agent" || node.kind === "command")
                  .map((node) => (
                    <div key={node.id} className={cn(fieldClass, "min-w-[240px]")}>
                      <Label htmlFor={`visual-workflow-preview-summary-${node.id}`}>
                        {t("visualWorkflow.preview.summary", { title: node.title })}
                      </Label>
                      <Input
                        id={`visual-workflow-preview-summary-${node.id}`}
                        value={summaries[node.id] ?? ""}
                        placeholder={t("visualWorkflow.preview.summaryPlaceholder")}
                        onChange={(event) => setSummaries((current) => ({ ...current, [node.id]: event.target.value }))}
                      />
                    </div>
                  ))}
              </div>
            </div>
          ) : null}
          <ol className="flex flex-col gap-2">
            {preview.map((step) => (
              <li
                key={step.nodeId}
                data-preview-node={step.nodeId}
                data-preview-runs={step.runs ? "true" : "false"}
                className={cn("rounded-md border border-border p-2 text-ui-sm", !step.runs && "opacity-60")}
              >
                <div className="font-medium">
                  {step.title} —{" "}
                  {step.runs
                    ? step.kind === "branch"
                      ? t(step.ok ? "visualWorkflow.preview.takesYes" : "visualWorkflow.preview.takesNo")
                      : step.kind === "guardrail"
                        ? t(step.ok ? "visualWorkflow.preview.guardrailPasses" : "visualWorkflow.preview.guardrailFails")
                        : t(step.ok ? "visualWorkflow.preview.runsOk" : "visualWorkflow.preview.runsFails")
                    : t("visualWorkflow.preview.skipped")}
                </div>
                {step.checked !== undefined ? (
                  <pre
                    data-preview-checked={step.nodeId}
                    className="mt-1 whitespace-pre-wrap font-mono text-ui-sm text-foreground-subtle"
                  >
                    {step.checked}
                  </pre>
                ) : null}
                {step.violations !== undefined && step.violations.length > 0 ? (
                  <ul className="mt-1 list-disc pl-5 text-ui-sm text-destructive" data-preview-violations={step.nodeId}>
                    {step.violations.map((violation, index) => (
                      <li key={index}>{t("visualWorkflow.preview.violation", { violation })}</li>
                    ))}
                  </ul>
                ) : null}
                {step.prompt !== undefined ? (
                  <pre className="mt-1 whitespace-pre-wrap font-mono text-ui-sm text-foreground-subtle">{step.prompt}</pre>
                ) : null}
                {step.command !== undefined ? (
                  <code className="mt-1 block font-mono text-ui-sm text-foreground-subtle">{step.command}</code>
                ) : null}
              </li>
            ))}
          </ol>
        </section>
      ) : null}
    </>
  );
}
