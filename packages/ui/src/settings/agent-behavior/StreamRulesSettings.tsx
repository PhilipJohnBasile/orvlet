// Settings → Agent behavior → Stream rules (specs/stream-rules.md): the user's rules and the active
// local project's rules. The files belong to the local Host; project rules apply only in a trusted
// folder. A rule adds a correction message and nothing else.
import { useCallback, useEffect, useState } from "react";
import type { StreamRulesScopeView, StreamRulesView } from "@orvlet/services";
import {
  LOOP_MONITOR_DEFAULT_THRESHOLD,
  LOOP_MONITOR_MAX_THRESHOLD,
  LOOP_MONITOR_MIN_THRESHOLD,
  STREAM_RULES_DEFAULT_MAX_RETRIES,
  STREAM_RULES_MAX,
  STREAM_RULES_MAX_RETRIES_LIMIT,
  checkStreamRuleRegex,
  type LoopMonitorSettings,
  type StreamRule,
  type StreamRulesFile,
} from "@orvlet/shared/stream-rules";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { invalidateLocalDraftRuntimes } from "@/lib/orvletDraftSkillInvalidation.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";

function RuleEditor({
  rule,
  onChange,
  onRemove,
}: {
  rule: StreamRule;
  onChange: (next: StreamRule) => void;
  onRemove: () => void;
}) {
  const regexProblem = rule.match === "regex" && rule.pattern ? checkStreamRuleRegex(rule.pattern) : null;
  return (
    <div className="space-y-2 rounded-md border border-border p-3" data-testid="stream-rule">
      <div className="flex flex-wrap items-center gap-2">
        <Input
          className="w-40"
          aria-label="Rule id"
          placeholder="no-todos"
          value={rule.id}
          onChange={(event) => onChange({ ...rule, id: event.target.value.toLowerCase() })}
        />
        <Input
          className="w-48"
          aria-label="Rule name"
          placeholder="No TODOs"
          value={rule.name ?? ""}
          onChange={(event) => {
            const { name: _previous, ...rest } = rule;
            onChange(event.target.value ? { ...rest, name: event.target.value } : rest);
          }}
        />
        <Select value={rule.match} onValueChange={(match) => onChange({ ...rule, match: match as StreamRule["match"] })}>
          <SelectTrigger className="w-48 min-w-0 justify-between" aria-label="Match">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="phrase">Phrase</SelectItem>
            <SelectItem value="regex">Regular expression</SelectItem>
          </SelectContent>
        </Select>
        <label className="flex items-center gap-2 text-ui-base">
          <Switch
            aria-label="Enabled"
            checked={rule.enabled !== false}
            onCheckedChange={(enabled) => onChange({ ...rule, enabled })}
          />
          Enabled
        </label>
        <Button variant="ghost" size="sm" onClick={onRemove}>
          Remove
        </Button>
      </div>
      <Input
        aria-label="Pattern"
        placeholder="TODO: implement"
        value={rule.pattern}
        onChange={(event) => onChange({ ...rule, pattern: event.target.value })}
      />
      {regexProblem ? <p className="text-ui-xs text-warning">{regexProblem}</p> : null}
      <Textarea
        aria-label="Correction sent to the model"
        placeholder="Don't leave TODOs; implement it."
        rows={2}
        value={rule.correction}
        onChange={(event) => onChange({ ...rule, correction: event.target.value })}
      />
    </div>
  );
}

/** The loop monitor (specs/loop-monitor.md): a user setting stored in the user stream rules file. */
export function LoopMonitorEditor({
  value,
  onChange,
}: {
  value: LoopMonitorSettings | undefined;
  onChange: (next: LoopMonitorSettings) => void;
}) {
  const current: LoopMonitorSettings = value ?? { enabled: false, action: "flag", threshold: LOOP_MONITOR_DEFAULT_THRESHOLD };
  const [thresholdText, setThresholdText] = useState(String(current.threshold));
  useEffect(() => setThresholdText(String(current.threshold)), [current.threshold]);
  return (
    <div className="space-y-3 rounded-md border border-border p-3" data-testid="loop-monitor">
      <div className="flex items-start justify-between gap-4">
        <div className="min-w-0">
          <div className="text-ui-base font-medium text-foreground">
            Loop monitor
          </div>
          <p className="mt-1 text-ui-sm text-foreground-subtle">
            While the model streams, watch for text that repeats itself while the model's own token probabilities are low.
            Needs a server that returns log-probabilities (the Orvlet Engine, llama.cpp, vLLM and other OpenAI-compatible
            servers); with other providers it does nothing.
          </p>
        </div>
        <Switch
          aria-label="Loop monitor"
          checked={current.enabled}
          onCheckedChange={(enabled) => onChange({ ...current, enabled })}
        />
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex items-center gap-2 text-ui-base">
          <span>When a loop is found</span>
          <Select
            value={current.action}
            disabled={!current.enabled}
            onValueChange={(action) => onChange({ ...current, action: action as LoopMonitorSettings["action"] })}
          >
            <SelectTrigger className="min-w-0 justify-between" aria-label="When a loop is found">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="flag">Show a notice</SelectItem>
              <SelectItem value="stop">Stop the step and ask again once</SelectItem>
            </SelectContent>
          </Select>
        </div>
        <label className="flex items-center gap-2 text-ui-base">
          Below confidence
          <Input
            className="w-20"
            inputMode="decimal"
            aria-label="Loop monitor confidence threshold"
            disabled={!current.enabled}
            value={thresholdText}
            onChange={(event) => {
              setThresholdText(event.target.value);
              const next = Number(event.target.value);
              if (Number.isFinite(next) && next >= LOOP_MONITOR_MIN_THRESHOLD && next <= LOOP_MONITOR_MAX_THRESHOLD) {
                onChange({ ...current, threshold: next });
              }
            }}
          />
        </label>
      </div>
    </div>
  );
}

function ScopeEditor({
  title,
  description,
  scope,
  view,
  onSave,
  notice,
}: {
  title: string;
  description: string;
  scope: "user" | "project";
  view: StreamRulesScopeView;
  onSave: (file: StreamRulesFile) => Promise<void>;
  notice?: string;
}) {
  const [file, setFile] = useState<StreamRulesFile>(view.file);
  const [saving, setSaving] = useState(false);
  useEffect(() => setFile(view.file), [view.file]);
  const dirty = JSON.stringify(file) !== JSON.stringify(view.file);
  const setRule = (index: number, rule: StreamRule | null) =>
    setFile((current) => ({
      ...current,
      rules: rule === null ? current.rules.filter((_, position) => position !== index) : current.rules.map((item, position) => (position === index ? rule : item)),
    }));
  return (
    <SettingsSubsection title={title} description={description}>
      <div className="space-y-3 p-4" data-testid={`stream-rules-${scope}`}>
        <p className="break-all text-ui-xs text-muted-foreground">{view.path}</p>
        {notice ? <p className="text-ui-sm text-warning">{notice}</p> : null}
        {view.issues.length > 0 ? (
          <p className="text-ui-sm text-warning">
            {view.issues.length} rule(s) in the file are ignored: {view.issues.map((issue) => (issue.id ? `${issue.id}: ${issue.reason}` : issue.reason)).join("; ")}
          </p>
        ) : null}
        {file.rules.map((rule, index) => (
          <RuleEditor key={index} rule={rule} onChange={(next) => setRule(index, next)} onRemove={() => setRule(index, null)} />
        ))}
        {scope === "user" ? (
          <label className="flex items-center gap-2 text-ui-base">
            Retries per turn
            <Input
              className="w-20"
              inputMode="numeric"
              aria-label="Retries per turn"
              value={String(file.maxRetriesPerTurn ?? STREAM_RULES_DEFAULT_MAX_RETRIES)}
              onChange={(event) => {
                const value = Number(event.target.value);
                if (Number.isInteger(value) && value >= 1 && value <= STREAM_RULES_MAX_RETRIES_LIMIT) {
                  setFile((current) => ({ ...current, maxRetriesPerTurn: value }));
                }
              }}
            />
          </label>
        ) : null}
        {scope === "user" ? (
          <LoopMonitorEditor
            value={file.loopMonitor}
            onChange={(loopMonitor) => setFile((current) => ({ ...current, loopMonitor }))}
          />
        ) : null}
        <div className="flex gap-2">
          <Button
            variant="outline"
            size="sm"
            disabled={file.rules.length >= STREAM_RULES_MAX}
            onClick={() =>
              setFile((current) => ({
                ...current,
                rules: [...current.rules, { id: `rule-${current.rules.length + 1}`, match: "phrase", pattern: "", correction: "" }],
              }))
            }
          >
            Add rule
          </Button>
          <Button
            size="sm"
            disabled={!dirty || saving}
            data-testid={`stream-rules-${scope}-save`}
            onClick={() => {
              setSaving(true);
              void onSave(file).finally(() => setSaving(false));
            }}
          >
            Save
          </Button>
        </div>
      </div>
    </SettingsSubsection>
  );
}

export function StreamRulesSettings({
  workspacePath,
  workspaceIdentity,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
}) {
  const service = useOptionalServices()?.agentCustomizationService ?? null;
  const [view, setView] = useState<StreamRulesView | null>(null);
  const [error, setError] = useState<string | null>(null);
  const target = {
    ...(workspacePath ? { workspacePath } : {}),
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  };
  const targetKey = JSON.stringify(target);
  const load = useCallback(() => {
    if (!service) return;
    service.getStreamRules(JSON.parse(targetKey) as typeof target).then(
      (next) => {
        setView(next);
        setError(null);
      },
      (cause: unknown) => setError(getErrorMessage(cause)),
    );
  }, [service, targetKey]);
  useEffect(load, [load]);

  const save = async (scope: "user" | "project", file: StreamRulesFile) => {
    if (!service) return;
    try {
      setView(await service.saveStreamRules({ ...target, scope, file }));
      invalidateLocalDraftRuntimes();
      toast("Stream rules saved. They apply to new tasks and tasks you open again.");
    } catch (cause) {
      toast(`Could not save: ${getErrorMessage(cause)}`, { variant: "warning" });
    }
  };

  if (!service) return <p className="text-ui-sm text-muted-foreground">Stream rules are not available on this host.</p>;
  if (error) return <p className="text-ui-sm text-warning">Stream rules could not be read: {error}</p>;
  if (!view) return <p className="text-ui-sm text-muted-foreground">Loading stream rules…</p>;
  return (
    <>
      <ScopeEditor
        title="Stream rules"
        description="When the model's streamed answer matches a rule, Orvlet stops it and asks again with the rule's correction, at most a few times per turn. Rules only add a correction; they never change permissions."
        scope="user"
        view={view.user}
        onSave={(file) => save("user", file)}
      />
      {view.project ? (
        <ScopeEditor
          title="Project stream rules"
          description="Rules for this project, stored in its .orvlet folder. They apply only while the folder is trusted."
          scope="project"
          view={view.project}
          onSave={(file) => save("project", file)}
          {...(view.project.trusted ? {} : { notice: "This folder is not trusted, so its stream rules are ignored. Trust it in Settings → Hooks." })}
        />
      ) : null}
    </>
  );
}
