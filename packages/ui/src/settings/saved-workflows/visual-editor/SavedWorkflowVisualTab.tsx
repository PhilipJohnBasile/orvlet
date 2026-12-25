// "Visual editor" tab of a saved workflow (specs/visual-workflow-editor.md). A workflow whose script
// carries a drawing that still matches opens in the editor; any other workflow says why and offers to
// replace it with a new drawing (saving keeps the current file as a version).
import { useMemo, useState } from "react";
import {
  readVisualWorkflowGraphFromScript,
  type OrvletWorkflowsGetResult,
} from "@orvlet/shared";
import type { IOrvletAgentService, OrvletAgentSavedWorkflowTarget } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { VisualWorkflowEditor } from "@/settings/saved-workflows/visual-editor/LazyVisualWorkflowEditor.js";

export function SavedWorkflowVisualTab({
  agentService,
  target,
  name,
  detail,
  onSaved,
}: {
  agentService: IOrvletAgentService;
  target: OrvletAgentSavedWorkflowTarget;
  name: string;
  detail: Extract<OrvletWorkflowsGetResult, { ok: true }>;
  onSaved: () => void;
}) {
  const { intl } = useOrvletIntl();
  const [replace, setReplace] = useState(false);
  const read = useMemo(
    () => readVisualWorkflowGraphFromScript(detail.script, { argNames: Object.keys(detail.meta.args ?? {}) }),
    [detail],
  );
  if (!read.ok && !replace) {
    return (
      <div className="flex flex-col items-start gap-3 rounded-lg border border-border p-4">
        <p className="text-ui-base text-foreground-subtle">
          {intl.formatMessage({ id: `visualWorkflow.notVisual.${read.reason}` })}
        </p>
        <Button type="button" variant="outline" onClick={() => setReplace(true)}>
          {intl.formatMessage({ id: "visualWorkflow.notVisual.replace" })}
        </Button>
      </div>
    );
  }
  return (
    <VisualWorkflowEditor
      key={detail.sha256 ?? "unknown"}
      agentService={agentService}
      target={target}
      existing={{ name, meta: detail.meta, graph: read.ok ? read.graph : null, sha256: detail.sha256 }}
      onSaved={() => {
        setReplace(false);
        onSaved();
      }}
    />
  );
}
