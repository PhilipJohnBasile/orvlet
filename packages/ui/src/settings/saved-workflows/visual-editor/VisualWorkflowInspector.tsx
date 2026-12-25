// Side panel of the visual workflow editor: edits the selected step or connection
// (specs/visual-workflow-editor.md).
import { useState, type Dispatch, type SetStateAction } from "react";
import {
  isVisualWorkflowChoiceNode,
  type VisualWorkflowGraph,
  type VisualWorkflowGraphNode,
  type VisualWorkflowGuardrailNode,
} from "@orvlet/shared";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  formatToolList,
  parseArgumentLines,
  parseMaxCharacters,
  parseTermLines,
  parseToolList,
  removeVisualWorkflowEdge,
  removeVisualWorkflowNode,
  setVisualWorkflowEdgeLabel,
  updateVisualWorkflowNode,
} from "@/settings/saved-workflows/visual-editor/visualWorkflowEditorModel.js";

type Translate = (id: string, values?: Record<string, string | number>) => string;
export type VisualWorkflowSelection = { kind: "node"; id: string } | { kind: "edge"; id: string } | null;

export const fieldClass = "flex flex-col gap-1.5";
export const selectClass = "h-8 rounded-md border border-border bg-background px-2 text-ui-base";

export function VisualWorkflowInspector({
  graph,
  selected,
  setGraph,
  setSelected,
  t,
}: {
  graph: VisualWorkflowGraph;
  selected: VisualWorkflowSelection;
  setGraph: Dispatch<SetStateAction<VisualWorkflowGraph>>;
  setSelected: (selected: VisualWorkflowSelection) => void;
  t: Translate;
}) {
  const selectedNode =
    selected?.kind === "node" ? graph.nodes.find((node) => node.id === selected.id) : undefined;
  const selectedEdge =
    selected?.kind === "edge" ? graph.edges.find((edge) => edge.id === selected.id) : undefined;
  const edgeSource =
    selectedEdge === undefined ? undefined : graph.nodes.find((node) => node.id === selectedEdge.from);
  return (
        <aside
          className="flex w-[300px] shrink-0 flex-col gap-3 overflow-auto rounded-lg border border-border p-3"
          aria-label={t("visualWorkflow.inspector")}
        >
          {selectedNode ? (
            <NodeInspector
              key={selectedNode.id}
              node={selectedNode}
              graph={graph}
              t={t}
              onChange={(patch) => setGraph((current) => updateVisualWorkflowNode(current, selectedNode.id, patch))}
              onRemove={() => {
                setGraph((current) => removeVisualWorkflowNode(current, selectedNode.id));
                setSelected(null);
              }}
            />
          ) : selectedEdge ? (
            <div className="flex flex-col gap-3">
              <h3 className="text-ui-base font-medium">{t("visualWorkflow.inspector.edge")}</h3>
              {edgeSource !== undefined && isVisualWorkflowChoiceNode(edgeSource) ? (
                <div className={fieldClass}>
                  <Label htmlFor="visual-workflow-edge-when">
                    {t(edgeSource.kind === "guardrail" ? "visualWorkflow.inspector.edgeWhenGuardrail" : "visualWorkflow.inspector.edgeWhen")}
                  </Label>
                  <Select
                    value={selectedEdge.when ?? "yes"}
                    onValueChange={(value) =>
                      setGraph((current) =>
                        setVisualWorkflowEdgeLabel(current, selectedEdge.id, value === "no" ? "no" : "yes"),
                      )
                    }
                  >
                    <SelectTrigger id="visual-workflow-edge-when" className={selectClass}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="yes">{t(edgeLabelId(edgeSource.kind, "yes"))}</SelectItem>
                      <SelectItem value="no">{t(edgeLabelId(edgeSource.kind, "no"))}</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
              ) : null}
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  setGraph((current) => removeVisualWorkflowEdge(current, selectedEdge.id));
                  setSelected(null);
                }}
              >
                {t("visualWorkflow.inspector.removeEdge")}
              </Button>
            </div>
          ) : (
            <p className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.inspector.empty")}</p>
          )}
        </aside>
  );
}

function NodeInspector({
  node,
  graph,
  t,
  onChange,
  onRemove,
}: {
  node: VisualWorkflowGraphNode;
  graph: VisualWorkflowGraph;
  t: (id: string, values?: Record<string, string | number>) => string;
  onChange: (patch: Partial<VisualWorkflowGraphNode>) => void;
  onRemove: () => void;
}) {
  const id = (field: string) => `visual-workflow-${node.id}-${field}`;
  return (
    <div className="flex flex-col gap-3" data-inspector-node={node.id}>
      <h3 className="text-ui-base font-medium">{t(`visualWorkflow.kind.${node.kind}`)}</h3>
      <div className={fieldClass}>
        <Label htmlFor={id("title")}>{t("visualWorkflow.field.title")}</Label>
        <Input id={id("title")} value={node.title} onChange={(event) => onChange({ title: event.target.value })} />
      </div>
      {node.kind === "agent" ? (
        <>
          <div className={fieldClass}>
            <Label htmlFor={id("actor")}>{t("visualWorkflow.field.actor")}</Label>
            <Input id={id("actor")} value={node.actor} onChange={(event) => onChange({ actor: event.target.value })} />
          </div>
          <div className={fieldClass}>
            <Label htmlFor={id("role")}>{t("visualWorkflow.field.role")}</Label>
            <Textarea id={id("role")} rows={3} value={node.role} onChange={(event) => onChange({ role: event.target.value })} />
          </div>
          <div className={fieldClass}>
            <Label htmlFor={id("prompt")}>{t("visualWorkflow.field.prompt")}</Label>
            <Textarea id={id("prompt")} rows={5} value={node.prompt} onChange={(event) => onChange({ prompt: event.target.value })} />
            <span className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.field.promptHint", { stepSyntax: "{{steps.ID}}", argSyntax: "{{args.NAME}}" })}</span>
          </div>
          <div className={fieldClass}>
            <Label htmlFor={id("tools")}>{t("visualWorkflow.field.tools")}</Label>
            <Input
              id={id("tools")}
              defaultValue={formatToolList(node.tools)}
              onBlur={(event) => {
                const tools = parseToolList(event.target.value);
                onChange(tools === undefined ? { tools: undefined } : { tools });
              }}
            />
            <span className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.field.toolsHint")}</span>
          </div>
        </>
      ) : node.kind === "command" ? (
        <>
          <div className={fieldClass}>
            <Label htmlFor={id("command")}>{t("visualWorkflow.field.command")}</Label>
            <Input id={id("command")} value={node.command} onChange={(event) => onChange({ command: event.target.value })} />
          </div>
          <div className={fieldClass}>
            <Label htmlFor={id("args")}>{t("visualWorkflow.field.args")}</Label>
            <Textarea
              id={id("args")}
              rows={3}
              defaultValue={node.args.join("\n")}
              onBlur={(event) => onChange({ args: parseArgumentLines(event.target.value) })}
            />
          </div>
        </>
      ) : node.kind === "gate" ? (
        <div className={fieldClass}>
          <Label htmlFor={id("summary")}>{t("visualWorkflow.field.gateSummary")}</Label>
          <Textarea
            id={id("summary")}
            rows={4}
            value={node.summary}
            onChange={(event) => onChange({ summary: event.target.value })}
          />
          <span className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.field.gateHint")}</span>
        </div>
      ) : node.kind === "guardrail" ? (
        <GuardrailFields node={node} id={id} t={t} onChange={onChange} />
      ) : (
        <div className={fieldClass}>
          <Label htmlFor={id("source")}>{t("visualWorkflow.field.source")}</Label>
          <Select value={toSelectValue(node.source)} onValueChange={(raw) => onChange({ source: fromSelectValue(raw) })}>
            <SelectTrigger id={id("source")} className={selectClass}>
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value={SELECT_EMPTY_VALUE}>{t("visualWorkflow.field.sourceChoose")}</SelectItem>
              {graph.nodes
                .filter((candidate) => candidate.kind !== "branch")
                .map((candidate) => (
                  <SelectItem key={candidate.id} value={candidate.id}>
                    {candidate.title || candidate.id}
                  </SelectItem>
                ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <Button type="button" variant="outline" size="sm" onClick={onRemove}>
        {t("visualWorkflow.inspector.removeNode")}
      </Button>
    </div>
  );
}

/** Message id of a yes/no connection label; a guardrail's connections read "pass" and "fail". */
export function edgeLabelId(kind: VisualWorkflowGraphNode["kind"], when: "yes" | "no"): string {
  return kind === "guardrail" ? `visualWorkflow.edge.guardrail.${when}` : `visualWorkflow.edge.${when}`;
}

function GuardrailFields({
  node,
  id,
  t,
  onChange,
}: {
  node: VisualWorkflowGuardrailNode;
  id: (field: string) => string;
  t: Translate;
  onChange: (patch: Partial<VisualWorkflowGraphNode>) => void;
}) {
  const [maxText, setMaxText] = useState(node.maxCharacters === undefined ? "" : String(node.maxCharacters));
  const maxValue = parseMaxCharacters(maxText);
  return (
    <>
      <div className={fieldClass}>
        <Label htmlFor={id("input")}>{t("visualWorkflow.field.guardrailInput")}</Label>
        <Textarea id={id("input")} rows={2} value={node.input} onChange={(event) => onChange({ input: event.target.value })} />
        <span className="text-ui-sm text-foreground-subtle">
          {t("visualWorkflow.field.guardrailInputHint", { stepSyntax: "{{steps.ID}}", argSyntax: "{{args.NAME}}" })}
        </span>
      </div>
      <div className={fieldClass}>
        <Label htmlFor={id("blocked")}>{t("visualWorkflow.field.blockedTerms")}</Label>
        <Textarea
          id={id("blocked")}
          rows={4}
          defaultValue={node.blockedTerms.join("\n")}
          onChange={(event) => onChange({ blockedTerms: parseTermLines(event.target.value) })}
        />
      </div>
      <div className={fieldClass}>
        <Label htmlFor={id("required")}>{t("visualWorkflow.field.requiredTerms")}</Label>
        <Textarea
          id={id("required")}
          rows={2}
          defaultValue={node.requiredTerms.join("\n")}
          onChange={(event) => onChange({ requiredTerms: parseTermLines(event.target.value) })}
        />
        <span className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.field.termsHint")}</span>
      </div>
      <div className={fieldClass}>
        <Label htmlFor={id("max")}>{t("visualWorkflow.field.maxCharacters")}</Label>
        <Input
          id={id("max")}
          inputMode="numeric"
          value={maxText}
          aria-invalid={maxValue === null}
          onChange={(event) => {
            setMaxText(event.target.value);
            const parsed = parseMaxCharacters(event.target.value);
            if (parsed === null) return;
            onChange({ maxCharacters: parsed });
          }}
        />
        {maxValue === null ? (
          <span className="text-ui-sm text-destructive">{t("visualWorkflow.field.maxCharactersInvalid")}</span>
        ) : null}
      </div>
      <label className="flex items-center gap-2 text-ui-sm">
        <Checkbox
          checked={node.caseSensitive === true}
          onCheckedChange={(checked) => onChange({ caseSensitive: checked === true ? true : undefined })}
          aria-label={t("visualWorkflow.field.caseSensitive")}
        />
        {t("visualWorkflow.field.caseSensitive")}
      </label>
      <p className="text-ui-sm text-foreground-subtle">{t("visualWorkflow.field.guardrailNote")}</p>
    </>
  );
}
