// "New runner task" in the Runner tasks dialog (specs/cloud-runner-sessions.md, "Desktop: Runner
// tasks"): a saved runner environment, a mode, whether to send the history, and an instruction.
// Nothing is sent before Start.
import { useEffect, useState, type FormEvent } from "react";
import { LoaderIcon, Play } from "lucide-react";
import {
  RUNNER_TASK_INSTRUCTION_MAX_CHARS,
  type RunnerEnvironmentSummary,
  type RunnerTaskMode,
  type RunnerTaskStartRequest,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Label } from "@/components/ui/label.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import {
  RUNNER_TASK_FULL_ACCESS_WARNING,
  RUNNER_TASK_HISTORY_WARNING,
  RUNNER_TASK_MODE_LABELS,
} from "@/runner-tasks/runnerTaskLabels.js";

/** Edit first: the default; Full access last and never preselected. */
const MODE_ORDER: readonly RunnerTaskMode[] = ["edit", "plan", "build", "yolo"];

export function RunnerTaskNewForm({
  environments,
  busy,
  onStart,
  onCancel,
}: {
  /** Null while the saved profiles load. */
  environments: RunnerEnvironmentSummary[] | null;
  busy: boolean;
  onStart: (request: Omit<RunnerTaskStartRequest, "workspacePath">) => void;
  onCancel: () => void;
}) {
  const [environment, setEnvironment] = useState("");
  const [mode, setMode] = useState<RunnerTaskMode>("edit");
  const [history, setHistory] = useState(false);
  const [instruction, setInstruction] = useState("");

  useEffect(() => {
    if (!environment && environments && environments.length > 0) setEnvironment(environments[0]!.environment.name);
  }, [environment, environments]);

  if (environments === null) {
    return (
      <p className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
        <LoaderIcon className="size-4 animate-spin" /> Loading runner environments…
      </p>
    );
  }
  if (environments.length === 0) {
    return (
      <div className="flex flex-col gap-2" data-testid="runner-task-no-environment">
        <p className="text-ui-sm text-foreground-subtle">No runner environment yet. Add one in Settings &gt; Environments.</p>
        <div>
          <Button type="button" variant="ghost" onClick={onCancel}>
            Cancel
          </Button>
        </div>
      </div>
    );
  }
  const chosen = environments.find((summary) => summary.environment.name === environment);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (!chosen || !instruction.trim() || busy) return;
    onStart({ environment: chosen.environment.name, expectedIdentity: chosen.identity, instruction, mode, history });
  };
  return (
    <form className="flex flex-col gap-3 rounded border border-border p-3" data-testid="runner-task-new-form" onSubmit={submit}>
      <div className="grid grid-cols-2 gap-3">
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="runner-task-environment">Environment</Label>
          <Select value={toSelectValue(environment)} onValueChange={(value) => setEnvironment(fromSelectValue(value))}>
            <SelectTrigger id="runner-task-environment" data-testid="runner-task-environment" className="w-full justify-between">
              <SelectValue placeholder="Select an environment" />
            </SelectTrigger>
            <SelectContent>
              {environments.map((summary) => (
                <SelectItem key={summary.environment.name} value={summary.environment.name}>
                  {summary.environment.name} — {summary.identity}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="runner-task-mode">Mode</Label>
          <Select value={mode} onValueChange={(value) => setMode(value as RunnerTaskMode)}>
            <SelectTrigger id="runner-task-mode" data-testid="runner-task-mode" className="w-full justify-between">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {MODE_ORDER.map((value) => (
                <SelectItem key={value} value={value}>
                  {RUNNER_TASK_MODE_LABELS[value]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      </div>
      {mode === "yolo" ? (
        <p className="text-ui-sm text-warning" data-testid="runner-task-full-access-warning">
          {RUNNER_TASK_FULL_ACCESS_WARNING}
        </p>
      ) : null}
      <label className="flex items-start gap-2 text-ui-sm">
        <Checkbox
          aria-label="Send the repository's history"
          data-testid="runner-task-history"
          checked={history}
          onCheckedChange={(value) => setHistory(value === true)}
        />
        <span>
          Send the repository's history
          {history ? (
            <span className="block text-warning" data-testid="runner-task-history-warning">
              {RUNNER_TASK_HISTORY_WARNING}
            </span>
          ) : null}
        </span>
      </label>
      <div className="flex flex-col gap-1.5">
        <Label htmlFor="runner-task-instruction">Instruction</Label>
        <Textarea
          id="runner-task-instruction"
          data-testid="runner-task-instruction"
          rows={4}
          maxLength={RUNNER_TASK_INSTRUCTION_MAX_CHARS}
          placeholder="What should the task do on the runner?"
          value={instruction}
          onChange={(event) => setInstruction(event.target.value)}
        />
        <p className="text-ui-xs text-foreground-subtle">
          The project's files, uncommitted changes included, are sent to the runner. Files that may contain secrets stay on
          this Mac. The runner uses its own model and credentials.
        </p>
      </div>
      <div className="flex justify-end gap-2">
        <Button type="button" variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
        <Button type="submit" disabled={busy || !chosen || !instruction.trim()} data-testid="runner-task-start">
          {busy ? <LoaderIcon className="animate-spin" /> : <Play className="size-4" />}
          {busy ? "Starting…" : "Start"}
        </Button>
      </div>
    </form>
  );
}
