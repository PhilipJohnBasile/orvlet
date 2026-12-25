// New-task menu → Run N attempts… (specs/attempts.md, "Entry points"): the prompt, 2–4 attempts and
// per attempt a model and a profile. The local Host creates the worktrees and tasks. In Boost mode
// (`/boost`, specs/multi-agent-commands.md) it also shows the project checks that run after each
// attempt; nothing runs until Start.
import { useEffect, useMemo, useState } from "react";
import { LoaderIcon } from "lucide-react";
import {
  ATTEMPT_MAX_COUNT,
  ATTEMPT_MIN_COUNT,
  BOOST_MAX_CHECKS,
  preselectBoostChecks,
  formatModelDisplayName,
  type BoostCheckDetection,
  type AttemptSpec,
  type AttemptSetSnapshot,
  type AttemptTaskMode,
  type ModelSelection,
} from "@orvlet/shared";
import type { ModelSelectionView } from "@orvlet/services";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Label } from "@/components/ui/label.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";
import type { EvidenceWorkspaceTarget } from "@/attempts/evidenceRequests.js";
import { boostChecksFromSelection } from "@/attempts/attemptsModel.js";

const CURRENT_MODEL = "__current__";
const PROFILES: Array<{ id: string; label: string }> = [
  { id: "default", label: "Default" },
  { id: "reviewer", label: "Reviewer (read-only)" },
  { id: "planner", label: "Planner (starts in plan mode)" },
];

interface ModelOption {
  value: string;
  label: string;
  selection: ModelSelection;
}

/** Enabled models of every provider, labelled `<provider> · <model>`. */
export function attemptModelOptions(view: ModelSelectionView | null): ModelOption[] {
  if (!view) return [];
  return view.providers.flatMap((provider) =>
    provider.models
      .filter((model) => model.config.enabled !== false)
      .map((model) => ({
        value: `${provider.providerId}\u0000${model.modelId}`,
        label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
        selection: { providerId: provider.providerId, modelId: model.modelId },
      })),
  );
}

interface AttemptRow {
  model: string;
  profile: string;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function RunAttemptsDialog({
  target,
  initialPrompt,
  boost,
  onClose,
  onStarted,
}: {
  target: EvidenceWorkspaceTarget;
  initialPrompt?: string;
  /** `/boost`: preset attempt count; shows the checks section. */
  boost?: { attempts: number };
  onClose: () => void;
  onStarted: (set: AttemptSetSnapshot) => void;
}) {
  const services = useOptionalBaseWorkspaceServices();
  const attemptService = services?.attemptService ?? null;
  const modelRead = useModelSelectionServiceView(services?.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const options = useMemo(() => attemptModelOptions(view), [view]);
  const [prompt, setPrompt] = useState(initialPrompt ?? "");
  const [count, setCount] = useState(boost?.attempts ?? ATTEMPT_MIN_COUNT);
  const [detection, setDetection] = useState<BoostCheckDetection | null>(null);
  const [detectError, setDetectError] = useState<string | null>(null);
  const [selectedChecks, setSelectedChecks] = useState<string[]>([]);
  const [otherCheck, setOtherCheck] = useState("");
  useEffect(() => {
    if (!boost || !attemptService) return;
    let cancelled = false;
    attemptService
      .detectBoostChecks({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
      })
      .then(
        (result) => {
          if (cancelled) return;
          setDetection(result);
          setSelectedChecks(preselectBoostChecks(result.suggestions));
        },
        (nextError: unknown) => {
          if (!cancelled) setDetectError(errorText(nextError));
        },
      );
    return () => {
      cancelled = true;
    };
  }, [attemptService, boost, target.workspaceIdentity, target.workspacePath]);
  const boostChecks = boost ? boostChecksFromSelection(detection, selectedChecks, otherCheck) : [];
  const checksBlocked =
    boost && boostChecks.length > 0 && detection
      ? !detection.trusted
        ? "Trust this folder before running its checks."
        : !detection.sandbox.ok
          ? detection.sandbox.reason
          : null
      : null;
  const [rows, setRows] = useState<AttemptRow[]>(() =>
    Array.from({ length: ATTEMPT_MAX_COUNT }, () => ({ model: CURRENT_MODEL, profile: "default" })),
  );
  const [mode, setMode] = useState<AttemptTaskMode>("build");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const updateRow = (index: number, patch: Partial<AttemptRow>) =>
    setRows((current) => current.map((row, rowIndex) => (rowIndex === index ? { ...row, ...patch } : row)));

  const start = async () => {
    if (!attemptService) return;
    setPending(true);
    setError(null);
    try {
      const attempts: AttemptSpec[] = rows.slice(0, count).map((row) => {
        const option = options.find((candidate) => candidate.value === row.model);
        return {
          ...(option ? { modelSelection: option.selection } : {}),
          ...(row.profile !== "default" ? { agentProfile: row.profile } : {}),
        };
      });
      const set = await attemptService.createAttemptSet({
        workspacePath: target.workspacePath,
        ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
        prompt,
        attempts,
        mode,
        ...(boost ? { boost: { task: prompt, checks: boostChecks } } : {}),
      });
      logger.info("[attempts] started an attempt set", { attempts: count, boost: Boolean(boost), checks: boostChecks.length });
      onStarted(set);
    } catch (nextError) {
      setError(errorText(nextError));
    } finally {
      setPending(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => (!open && !pending ? onClose() : undefined)}>
      <DialogContent className="max-h-[85vh] gap-4 overflow-y-auto sm:max-w-xl" data-testid="run-attempts-dialog">
        <DialogHeader>
          <DialogTitle>{boost ? "Boost" : "Run attempts"}</DialogTitle>
          <DialogDescription>
            Runs the same prompt several times, each attempt in its own worktree on a new branch (Settings → Git sets the prefix),
            in parallel. Local models may run one after another so they fit in memory. Your checkout is not changed
            until you apply an attempt.
            {boost
              ? " After each attempt the checks below run in its worktree, and a reviewer compares the attempts and recommends one."
              : null}
          </DialogDescription>
        </DialogHeader>
        {!attemptService ? (
          <p className="text-ui-base text-destructive">Attempts are available for local projects only.</p>
        ) : null}
        <form
          className="flex flex-col gap-3"
          onSubmit={(event) => {
            event.preventDefault();
            void start();
          }}
        >
          <div className="flex flex-col gap-1.5">
            <Label htmlFor="attempts-prompt">Prompt</Label>
            <Textarea
              id="attempts-prompt"
              value={prompt}
              autoFocus
              rows={5}
              placeholder="Describe the change every attempt should make"
              onChange={(event) => setPrompt(event.target.value)}
              data-testid="run-attempts-prompt"
            />
          </div>
          <div className="flex flex-col gap-1.5">
            <span className="text-ui-base text-foreground">Attempts</span>
            <div role="radiogroup" aria-label="Number of attempts" className="flex gap-1">
              {Array.from({ length: ATTEMPT_MAX_COUNT - ATTEMPT_MIN_COUNT + 1 }, (_, offset) => ATTEMPT_MIN_COUNT + offset).map((value) => (
                <button
                  key={value}
                  type="button"
                  role="radio"
                  aria-checked={count === value}
                  data-testid={`run-attempts-count-${value}`}
                  onClick={() => setCount(value)}
                  className={cn(
                    "h-7 min-w-9 rounded-lg px-2 text-ui-base text-foreground-subtle hover:bg-hover hover:text-foreground",
                    count === value && "bg-selected text-foreground",
                  )}
                >
                  {value}
                </button>
              ))}
            </div>
          </div>
          <div className="flex items-center gap-2">
            <span className="w-20 shrink-0 text-ui-base text-foreground">Mode</span>
            <Select value={mode} onValueChange={(value) => setMode(value as AttemptTaskMode)}>
              <SelectTrigger className="w-60" aria-label="Mode of every attempt" data-testid="run-attempts-mode">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="build">Ask before changes</SelectItem>
                <SelectItem value="edit">Edit automatically</SelectItem>
              </SelectContent>
            </Select>
          </div>
          <div className="flex flex-col gap-2">
            {rows.slice(0, count).map((row, index) => (
              <div key={index} className="flex flex-wrap items-center gap-2">
                <span className="w-20 shrink-0 text-ui-base text-foreground">Attempt {index + 1}</span>
                <Select value={row.model} onValueChange={(model) => updateRow(index, { model })}>
                  <SelectTrigger className="min-w-0 flex-1" aria-label={`Model of attempt ${index + 1}`} data-testid={`run-attempts-model-${index + 1}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value={CURRENT_MODEL}>Current model</SelectItem>
                    {options.map((option) => (
                      <SelectItem key={option.value} value={option.value}>
                        {option.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <Select value={row.profile} onValueChange={(profile) => updateRow(index, { profile })}>
                  <SelectTrigger className="w-48" aria-label={`Profile of attempt ${index + 1}`}>
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {PROFILES.map((profile) => (
                      <SelectItem key={profile.id} value={profile.id}>
                        {profile.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            ))}
          </div>
          {boost ? (
            <fieldset className="flex flex-col gap-1.5" data-testid="boost-checks">
              <legend className="text-ui-base text-foreground">Checks after each attempt</legend>
              {detectError ? <p className="text-ui-sm text-destructive">{detectError}</p> : null}
              {!detection && !detectError ? <p className="text-ui-sm text-foreground-subtle">Looking for the project's checks…</p> : null}
              {detection && detection.suggestions.length === 0 ? (
                <p className="text-ui-sm text-foreground-subtle">No checks were found in this project. Add one below, or run without checks.</p>
              ) : null}
              {detection?.suggestions.map((suggestion) => {
                const id = `boost-check-${suggestion.command}`;
                const checked = selectedChecks.includes(suggestion.command);
                return (
                  <div key={suggestion.command} className="flex min-w-0 items-center gap-2">
                    <Checkbox
                      id={id}
                      checked={checked}
                      disabled={!checked && boostChecks.length >= BOOST_MAX_CHECKS}
                      onCheckedChange={(value) =>
                        setSelectedChecks((current) =>
                          value === true ? [...current, suggestion.command] : current.filter((command) => command !== suggestion.command),
                        )
                      }
                    />
                    <Label htmlFor={id} className="min-w-0 truncate font-mono text-ui-sm" title={suggestion.command}>
                      {suggestion.command}
                    </Label>
                    <span className="shrink-0 text-ui-sm text-foreground-subtle">{suggestion.source}</span>
                  </div>
                );
              })}
              <div className="flex items-center gap-2">
                <Label htmlFor="boost-check-other" className="w-24 shrink-0 text-ui-sm">
                  Other check
                </Label>
                <Input
                  id="boost-check-other"
                  value={otherCheck}
                  placeholder="for example make check"
                  className="font-mono"
                  onChange={(event) => setOtherCheck(event.target.value)}
                  data-testid="boost-check-other"
                />
              </div>
              {detection?.sandbox.ok ? (
                <p className="text-ui-sm text-foreground-subtle">
                  Checks run one at a time in each attempt&apos;s worktree, in the sandbox ({detection.sandbox.label}), at most 5 minutes each.
                </p>
              ) : null}
              {checksBlocked ? <p className="text-ui-sm text-destructive" role="status">{checksBlocked}</p> : null}
            </fieldset>
          ) : null}
          {error ? <p className="text-ui-base text-destructive" role="alert">{error}</p> : null}
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={pending} onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" disabled={pending || !attemptService || !prompt.trim() || Boolean(checksBlocked)} data-testid="run-attempts-start">
              {pending ? <LoaderIcon className="animate-spin" /> : null}
              Run {count} attempts
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
