// Visual workflow editor (specs/visual-workflow-editor.md). Draws a branched graph of subagent,
// command, decision and custom guardrail steps, validates it as it changes, previews it on synthetic inputs, checks
// the generated script with the same analyzer and confirmation graph as CreateWorkflow, and saves it
// as an ordinary saved workflow. It never starts a run: running stays with the saved-workflow
// launcher and its permission flow, and scheduling stays with Automations.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { Connection, Edge, EdgeChange, Node as FlowNode, NodeChange } from "@/lib/orvletFlow.js";
import {
  compileVisualWorkflowGraph,
  previewVisualWorkflowGraph,
  validateVisualWorkflowGraph,
  VISUAL_WORKFLOW_TEMPLATES,
  type OrvletSavedWorkflowMeta,
  type OrvletWorkflowsCheckResult,
  type VisualWorkflowGraph,
  type VisualWorkflowGraphNode,
} from "@orvlet/shared";
import type { IOrvletAgentService, OrvletAgentSavedWorkflowTarget } from "@orvlet/services";
import { Canvas } from "@/components/ai-elements/canvas.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { cn } from "@/components/lib/utils.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  addVisualWorkflowNode,
  connectVisualWorkflowNodes,
  isValidVisualWorkflowName,
  moveVisualWorkflowNode,
  removeVisualWorkflowEdge,
  removeVisualWorkflowNode,
  sameVisualWorkflowGraph,
  TID_VISUAL_WORKFLOW_DISCARD,
  TID_VISUAL_WORKFLOW_EDITOR,
  TID_VISUAL_WORKFLOW_SAVE,
} from "@/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.js";
import {
  VisualWorkflowAddStepBar,
  VisualWorkflowIssuesList,
} from "@/settings/saved-workflows/visual-editor/VisualWorkflowEditorParts.js";
import { VisualWorkflowCheckPanel } from "@/settings/saved-workflows/visual-editor/VisualWorkflowCheckPanel.js";
import {
  edgeLabelId,
  fieldClass,
  selectClass,
  VisualWorkflowInspector,
  type VisualWorkflowSelection,
} from "@/settings/saved-workflows/visual-editor/VisualWorkflowInspector.js";
import { VisualWorkflowPreviewPanel } from "@/settings/saved-workflows/visual-editor/VisualWorkflowPreviewPanel.js";
import {
  VISUAL_WORKFLOW_NODE_TYPES,
  visualWorkflowNodeDetail,
  type StepNodeData,
} from "@/settings/saved-workflows/visual-editor/VisualWorkflowStepNode.js";

export interface VisualWorkflowEditorSaved {
  name: string;
  sha256: string;
}

interface VisualWorkflowEditorProps {
  agentService: IOrvletAgentService;
  target: OrvletAgentSavedWorkflowTarget;
  /** Existing workflow: its name, metadata, the graph read from its script and the file's SHA-256. */
  existing?: {
    name: string;
    meta: OrvletSavedWorkflowMeta;
    graph: VisualWorkflowGraph | null;
    sha256: string | undefined;
  };
  onSaved: (saved: VisualWorkflowEditorSaved) => void;
  /** New workflows only: leave the editor without saving. */
  onCancel?: () => void;
}


export function VisualWorkflowEditor({
  agentService,
  target,
  existing,
  onSaved,
  onCancel,
}: VisualWorkflowEditorProps) {
  const { intl } = useOrvletIntl();
  const t = useCallback(
    (id: string, values?: Record<string, string | number>) => intl.formatMessage({ id }, values),
    [intl],
  );
  const firstTemplate = VISUAL_WORKFLOW_TEMPLATES[0]!;
  const initialGraph = existing?.graph ?? firstTemplate.graph;
  const [baseline, setBaseline] = useState<VisualWorkflowGraph | null>(existing?.graph ?? null);
  const [graph, setGraph] = useState<VisualWorkflowGraph>(initialGraph);
  const [sha256, setSha256] = useState<string | null>(existing ? (existing.sha256 ?? null) : null);
  const [name, setName] = useState(existing?.name ?? "");
  const [description, setDescription] = useState(existing?.meta.description ?? firstTemplate.description);
  const [templateArgs, setTemplateArgs] = useState<OrvletSavedWorkflowMeta["args"]>(
    existing ? existing.meta.args : firstTemplate.args,
  );
  const [selected, setSelected] = useState<VisualWorkflowSelection>(null);
  const [check, setCheck] = useState<OrvletWorkflowsCheckResult | null>(null);
  const [checking, setChecking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [previewArgs, setPreviewArgs] = useState<Record<string, string>>({});
  const [outcomes, setOutcomes] = useState<Record<string, boolean>>({});
  const [summaries, setSummaries] = useState<Record<string, string>>({});

  const isNew = existing === undefined;
  const meta: OrvletSavedWorkflowMeta = useMemo(
    () => ({
      ...existing?.meta,
      description: description.trim(),
      ...(templateArgs === undefined || Object.keys(templateArgs).length === 0 ? {} : { args: templateArgs }),
    }),
    [description, existing?.meta, templateArgs],
  );
  const argNames = useMemo(() => Object.keys(meta.args ?? {}), [meta.args]);

  const issues = useMemo(() => validateVisualWorkflowGraph(graph, { argNames }), [argNames, graph]);
  const script = useMemo(
    () => (issues.length === 0 ? compileVisualWorkflowGraph(graph, { argNames }) : null),
    [argNames, graph, issues.length],
  );
  const preview = useMemo(
    () => {
      if (issues.length > 0) return null;
      // Only non-empty sample outputs replace the placeholder summary.
      const sampleSummaries = Object.fromEntries(Object.entries(summaries).filter(([, text]) => text.length > 0));
      return previewVisualWorkflowGraph(graph, { args: previewArgs, outcomes, summaries: sampleSummaries });
    },
    [graph, issues.length, outcomes, previewArgs, summaries],
  );
  const dirty = baseline === null || !sameVisualWorkflowGraph(graph, baseline) || (existing !== undefined && existing.meta.description !== description.trim());
  const nameValid = isValidVisualWorkflowName(name);

  // A changed graph invalidates the last analyzer check.
  useEffect(() => {
    setCheck(null);
  }, [script]);

  const issueNodeIds = useMemo(() => new Set(issues.flatMap((issue) => (issue.nodeId ? [issue.nodeId] : []))), [issues]);
  const ranNodeIds = useMemo(
    () => new Set(preview?.filter((step) => step.runs).map((step) => step.nodeId) ?? []),
    [preview],
  );

  const flowNodes = useMemo<FlowNode<StepNodeData>[]>(
    () =>
      graph.nodes.map((node) => ({
        id: node.id,
        position: node.position,
        selected: selected?.kind === "node" && selected.id === node.id,
        type: "step",
        data: {
          title: node.title || t("visualWorkflow.untitled"),
          kindLabel: t(`visualWorkflow.kind.${node.kind}`),
          detail: visualWorkflowNodeDetail(node, graph, t),
          invalid: issueNodeIds.has(node.id),
          skippedInPreview: preview !== null && !ranNodeIds.has(node.id),
        },
      })),
    [graph, issueNodeIds, preview, ranNodeIds, selected, t],
  );
  const flowEdges = useMemo<Edge[]>(
    () =>
      graph.edges.map((edge) => ({
        id: edge.id,
        source: edge.from,
        target: edge.to,
        selected: selected?.kind === "edge" && selected.id === edge.id,
        ...(edge.when === undefined
          ? {}
          : {
              label: t(
                edgeLabelId(graph.nodes.find((node) => node.id === edge.from)?.kind ?? "branch", edge.when),
              ),
            }),
      })),
    [graph.edges, graph.nodes, selected, t],
  );

  const onNodesChange = useCallback((changes: NodeChange[]) => {
    setGraph((current) => {
      let next = current;
      for (const change of changes) {
        if (change.type === "position" && change.position) {
          next = moveVisualWorkflowNode(next, change.id, change.position);
        } else if (change.type === "remove") {
          next = removeVisualWorkflowNode(next, change.id);
        }
      }
      return next;
    });
    for (const change of changes) {
      if (change.type === "select" && change.selected) setSelected({ kind: "node", id: change.id });
    }
  }, []);
  const onEdgesChange = useCallback((changes: EdgeChange[]) => {
    setGraph((current) => {
      let next = current;
      for (const change of changes) {
        if (change.type === "remove") next = removeVisualWorkflowEdge(next, change.id);
      }
      return next;
    });
    for (const change of changes) {
      if (change.type === "select" && change.selected) setSelected({ kind: "edge", id: change.id });
    }
  }, []);
  const onConnect = useCallback((connection: Connection) => {
    if (!connection.source || !connection.target) return;
    setGraph((current) => connectVisualWorkflowNodes(current, connection.source, connection.target));
  }, []);

  const addNode = useCallback(
    (kind: VisualWorkflowGraphNode["kind"]) => {
      const added = addVisualWorkflowNode(graph, kind);
      setGraph(added.graph);
      setSelected({ kind: "node", id: added.nodeId });
    },
    [graph],
  );

  const applyTemplate = useCallback(
    (templateId: string) => {
      const template = VISUAL_WORKFLOW_TEMPLATES.find((candidate) => candidate.id === templateId);
      if (template === undefined) return;
      setGraph(template.graph);
      setSelected(null);
      if (isNew) {
        setDescription(template.description);
        setTemplateArgs(template.args);
      }
    },
    [isNew],
  );

  const discard = useCallback(() => {
    if (baseline !== null) setGraph(baseline);
    setDescription(existing?.meta.description ?? description);
    setSelected(null);
    setSaveError(null);
  }, [baseline, description, existing?.meta.description]);

  const runCheck = useCallback(async () => {
    if (script === null) return;
    setChecking(true);
    try {
      setCheck(await agentService.checkSavedWorkflowScript({ ...target, script }));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("[VisualWorkflowEditor] Check failed", { error: message });
      toast(t("visualWorkflow.checkFailed", { reason: message }));
    } finally {
      setChecking(false);
    }
  }, [agentService, script, t, target]);

  const save = useCallback(async () => {
    if (script === null || !nameValid || meta.description.length === 0) return;
    setSaving(true);
    setSaveError(null);
    try {
      const result = await agentService.saveSavedWorkflowScript({
        ...target,
        name,
        meta,
        script,
        expectedSha256: sha256,
      });
      if (!result.ok) {
        if (result.display !== undefined) setCheck({ ok: false, display: result.display });
        setSaveError(t(`visualWorkflow.saveFailed.${result.reason}`));
        return;
      }
      setBaseline(graph);
      setSha256(result.sha256);
      toast(t("visualWorkflow.saved", { name }));
      onSaved({ name, sha256: result.sha256 });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("[VisualWorkflowEditor] Save failed", { error: message });
      setSaveError(message);
    } finally {
      setSaving(false);
    }
  }, [agentService, graph, meta, name, nameValid, onSaved, script, sha256, t, target]);

  const saveDisabledReason =
    issues.length > 0
      ? t("visualWorkflow.blocked.issues")
      : !nameValid
        ? t("visualWorkflow.blocked.name")
        : meta.description.length === 0
          ? t("visualWorkflow.blocked.description")
          : existing !== undefined && existing.sha256 === undefined
            ? t("visualWorkflow.blocked.oldHost")
            : !dirty
              ? t("visualWorkflow.blocked.unchanged")
              : null;

  return (
    <section data-testid={TID_VISUAL_WORKFLOW_EDITOR} className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end gap-3">
        {isNew ? (
          <div className={fieldClass}>
            <Label htmlFor="visual-workflow-name">{t("visualWorkflow.name")}</Label>
            <Input
              id="visual-workflow-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              aria-invalid={name.length > 0 && !nameValid}
              placeholder="review-and-fix"
            />
          </div>
        ) : null}
        {isNew ? (
          <div className={cn(fieldClass, "min-w-[280px] flex-1")}>
            <Label htmlFor="visual-workflow-description">{t("visualWorkflow.description")}</Label>
            <Input
              id="visual-workflow-description"
              value={description}
              onChange={(event) => setDescription(event.target.value)}
            />
          </div>
        ) : null}
        <div className={fieldClass}>
          <Label htmlFor="visual-workflow-template">{t("visualWorkflow.template")}</Label>
          <Select value={SELECT_EMPTY_VALUE} onValueChange={(raw) => applyTemplate(fromSelectValue(raw))}>
            <SelectTrigger id="visual-workflow-template" className={selectClass}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SELECT_EMPTY_VALUE}>{t("visualWorkflow.template.choose")}</SelectItem>
              {VISUAL_WORKFLOW_TEMPLATES.map((template) => (
                <SelectItem key={template.id} value={template.id}>
                  {template.title}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>

      <VisualWorkflowAddStepBar addNode={addNode} t={t} />

      <div className="flex min-h-[420px] gap-3">
        <div className="h-[420px] min-w-0 flex-1 overflow-hidden rounded-lg border border-border">
          <Canvas
            nodes={flowNodes}
            edges={flowEdges}
            nodeTypes={VISUAL_WORKFLOW_NODE_TYPES}
            onNodesChange={onNodesChange}
            onEdgesChange={onEdgesChange}
            onConnect={onConnect}
            onPaneClick={() => setSelected(null)}
          />
        </div>
        <VisualWorkflowInspector graph={graph} selected={selected} setGraph={setGraph} setSelected={setSelected} t={t} />
      </div>

      <VisualWorkflowIssuesList issues={issues} t={t} />

      <VisualWorkflowPreviewPanel
        graph={graph}
        preview={preview}
        argNames={argNames}
        previewArgs={previewArgs}
        setPreviewArgs={setPreviewArgs}
        outcomes={outcomes}
        setOutcomes={setOutcomes}
        summaries={summaries}
        setSummaries={setSummaries}
        t={t}
      />

      <VisualWorkflowCheckPanel script={script} check={check} checking={checking} runCheck={runCheck} t={t} />

      <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
        <Button
          type="button"
          data-testid={TID_VISUAL_WORKFLOW_SAVE}
          disabled={saving || saveDisabledReason !== null}
          onClick={() => void save()}
        >
          {saving ? t("visualWorkflow.saving") : t("visualWorkflow.save")}
        </Button>
        {baseline !== null ? (
          <Button
            type="button"
            variant="outline"
            data-testid={TID_VISUAL_WORKFLOW_DISCARD}
            disabled={!dirty || saving}
            onClick={discard}
          >
            {t("visualWorkflow.discard")}
          </Button>
        ) : null}
        {onCancel !== undefined ? (
          <Button type="button" variant="ghost" disabled={saving} onClick={onCancel}>
            {t("visualWorkflow.cancel")}
          </Button>
        ) : null}
        {saveDisabledReason !== null && !saving ? (
          <span className="text-ui-sm text-foreground-subtle">{saveDisabledReason}</span>
        ) : null}
        {saveError !== null ? <span className="text-ui-sm text-destructive">{saveError}</span> : null}
      </div>
      <p className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.runNote")}</p>
    </section>
  );
}
