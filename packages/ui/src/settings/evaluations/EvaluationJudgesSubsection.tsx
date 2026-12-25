// Settings → Evaluations → Judges (specs/post-run-model-scorers.md): models with a rubric that
// score completed results after a run (sampled) or on demand.
import { useCallback, useEffect, useState } from "react";
import { Pencil, Plus, Trash2 } from "lucide-react";
import type { IEvaluationService } from "@orvlet/services";
import type { EvaluationScorer, EvaluationScorerInput } from "@orvlet/shared/evaluation-insights";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

type JudgeService = Pick<IEvaluationService, "listScorers" | "saveScorer" | "deleteScorer">;

const EMPTY: EvaluationScorerInput = {
  name: "",
  judgeModel: "",
  instructions: "",
  scaleMin: 1,
  scaleMax: 10,
  passThreshold: 7,
  sampleRate: 0,
  enabled: true,
};

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function EvaluationJudgesSubsection({
  service,
  workspacePath,
  models,
  onScorersChange,
}: {
  service: JudgeService;
  workspacePath: string;
  models: ReadonlyArray<{ id: string; label: string }>;
  onScorersChange?: (scorers: EvaluationScorer[]) => void;
}) {
  const [scorers, setScorers] = useState<EvaluationScorer[]>([]);
  const [editing, setEditing] = useState<{ id?: string; draft: EvaluationScorerInput } | null>(null);
  const applyScorers = useCallback(
    (next: EvaluationScorer[]) => {
      setScorers(next);
      onScorersChange?.(next);
    },
    [onScorersChange],
  );
  const load = useCallback(() => {
    void service.listScorers({ workspacePath }).then(applyScorers, (error: unknown) => toast(describe(error), { variant: "warning" }));
  }, [applyScorers, service, workspacePath]);
  useEffect(load, [load]);

  const save = async (scorerId: string | undefined, scorer: EvaluationScorerInput) => {
    try {
      applyScorers(await service.saveScorer({ workspacePath, ...(scorerId ? { scorerId } : {}), scorer }));
      setEditing(null);
    } catch (error) {
      toast(describe(error), { variant: "warning" });
    }
  };

  return (
    <SettingsSubsection
      title="Judges"
      description="A judge is a model you choose that scores completed results against a rubric. Only its own request leaves this Mac, to the provider you chose."
    >
      {scorers.map((scorer) => (
        <SettingsRow
          key={scorer.id}
          label={scorer.name}
          description={`${scorer.judgeModel} · ${scorer.scaleMin}–${scorer.scaleMax}, passes at ${scorer.passThreshold} · ${
            scorer.sampleRate > 0 ? `scores ${Math.round(scorer.sampleRate * 100)}% of results after each run` : "on demand only"
          }`}
          control={
            <div className="flex items-center gap-1">
              <Switch
                aria-label={`${scorer.name} enabled`}
                checked={scorer.enabled}
                onCheckedChange={(enabled) => void save(scorer.id, { ...scorer, enabled })}
              />
              <Button size="icon-sm" variant="ghost" aria-label={`Edit ${scorer.name}`} onClick={() => setEditing({ id: scorer.id, draft: { ...scorer } })}>
                <Pencil />
              </Button>
              <Button
                size="icon-sm"
                variant="ghost"
                aria-label={`Delete ${scorer.name}`}
                onClick={() => void service.deleteScorer({ workspacePath, scorerId: scorer.id }).then(applyScorers)}
              >
                <Trash2 />
              </Button>
            </div>
          }
        />
      ))}
      {editing ? (
        <JudgeForm
          draft={editing.draft}
          models={models}
          onCancel={() => setEditing(null)}
          onSave={(draft) => void save(editing.id, draft)}
        />
      ) : (
        <SettingsRow
          label={scorers.length === 0 ? "No judges yet" : "Add another judge"}
          control={
            <Button size="sm" variant="outline" data-evaluation-judge-add="" onClick={() => setEditing({ draft: { ...EMPTY, judgeModel: models[0]?.id ?? "" } })}>
              <Plus className="size-3.5" />
              Add judge
            </Button>
          }
        />
      )}
    </SettingsSubsection>
  );
}

function JudgeForm({
  draft: initial,
  models,
  onCancel,
  onSave,
}: {
  draft: EvaluationScorerInput;
  models: ReadonlyArray<{ id: string; label: string }>;
  onCancel: () => void;
  onSave: (draft: EvaluationScorerInput) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const number = (key: "scaleMin" | "scaleMax" | "passThreshold") => (
    <Input
      type="number"
      className="h-7 w-20"
      value={draft[key] ?? ""}
      onChange={(event) => setDraft({ ...draft, [key]: Number(event.target.value) })}
    />
  );
  return (
    <div className="space-y-2 px-4 py-3 text-ui-sm" data-evaluation-judge-form="">
      <Input placeholder="Name, for example Clarity" maxLength={60} value={draft.name} onChange={(event) => setDraft({ ...draft, name: event.target.value })} />
      <Select value={draft.judgeModel} onValueChange={(nextValue) => setDraft({ ...draft, judgeModel: nextValue })}>
<SelectTrigger size="sm" className="h-7 w-full text-ui-sm" aria-label="Judge model">
<SelectValue />
</SelectTrigger>
<SelectContent>
        {models.map((model) => (
          <SelectItem value={model.id} key={model.id}>
            {model.label}
          </SelectItem>
        ))}
      </SelectContent>
</Select>
      <Select value={toSelectValue(draft.auditJudgeModel ?? "")} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setDraft({ ...draft, auditJudgeModel: nextValue || undefined }); }}>
<SelectTrigger size="sm" className="h-7 w-full text-ui-sm" aria-label="Audit judge model" data-evaluation-judge-audit="">
<SelectValue />
</SelectTrigger>
<SelectContent>
        <SelectItem value={SELECT_EMPTY_VALUE}>No audit judge</SelectItem>
        {models.map((model) => (
          <SelectItem value={model.id} key={model.id}>
            {`Audit with ${model.label}`}
          </SelectItem>
        ))}
      </SelectContent>
</Select>
      <Textarea
        placeholder="Rubric: what makes a good result, what lowers the score"
        maxLength={4000}
        value={draft.instructions}
        onChange={(event) => setDraft({ ...draft, instructions: event.target.value })}
      />
      <div className="flex flex-wrap items-center gap-2 text-foreground-subtle">
        Scale {number("scaleMin")} to {number("scaleMax")}, passes at {number("passThreshold")}
        <span className="ml-2">Score after each run</span>
        <Input
          type="number"
          className="h-7 w-20"
          min={0}
          max={100}
          value={Math.round((draft.sampleRate ?? 0) * 100)}
          onChange={(event) => setDraft({ ...draft, sampleRate: Math.min(100, Math.max(0, Number(event.target.value))) / 100 })}
        />
        % of results
      </div>
      <div className="flex justify-end gap-2">
        <Button size="sm" variant="ghost" onClick={onCancel}>
          Cancel
        </Button>
        <Button size="sm" data-evaluation-judge-save="" onClick={() => onSave(draft)}>
          Save judge
        </Button>
      </div>
    </div>
  );
}
