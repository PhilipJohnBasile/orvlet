/* eslint-disable max-lines -- Compare models keeps the list, new-comparison form, arena and leaderboard together so their state stays in one place. */
// Settings → Compare models (specs/model-comparisons.md): side-by-side comparisons with one
// composer for every model, the blind arena with votes, and the local leaderboard. Reads and
// sends through IModelComparisonService; the service owns the comparisons.
import { Empty } from "@/components/ui/empty.js";
import { SettingsNoProjectNotice } from "@/settings/SettingsNoProjectNotice.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Trash2Icon, TrophyIcon } from "lucide-react";
import type {
  ArenaStanding,
  ArenaVoteRecord,
  ComparisonPreset,
  ModelComparisonMode,
  ModelComparisonSummary,
  ModelComparisonView,
} from "@orvlet/shared/model-comparisons";
import { formatModelDisplayName, formatProviderDisplayName } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { ModelMark } from "@/components/ui/ModelMark.js";
import { SegmentedControl } from "@/components/ui/segmented-control.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { toast } from "@/components/ui/toast.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { clearPendingComparePair, consumePendingComparePreselect, peekPendingComparePair, type PendingComparePair } from "@/lib/comparePreselect.js";
import { useModelSelectionView } from "@/hooks/useModelSelectionView.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { logger } from "@/logger.js";
import { evaluationWorkspaceUnavailableReason } from "@/settings/evaluationsModel.js";
import { ArenaLeaderboard } from "@/settings/model-comparisons/ArenaLeaderboard.js";
import { ComparisonPane } from "@/settings/model-comparisons/ComparisonPane.js";
import {
  comparisonModelLabel,
  comparisonSelectionProblem,
  defaultLevelFor,
  type ComparisonModelChoice,
} from "@/settings/model-comparisons/modelComparisonsModel.js";

const UPDATED_FORMAT = new Intl.DateTimeFormat("en-US", { dateStyle: "medium", timeStyle: "short" });

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function ModelComparisonsSection({
  workspacePath,
  workspaceIdentity,
  workspacePurpose,
  onOpenModels,
}: {
  workspacePath?: string | null;
  workspaceIdentity?: string | null;
  workspacePurpose?: "project" | "conversation";
  onOpenModels?: () => void;
}) {
  const reason = evaluationWorkspaceUnavailableReason({ workspacePath, workspaceIdentity, workspacePurpose });
  // Compare models calls models directly and never reads project files; only remote or missing local
  // workspaces are unavailable, so users can compare models immediately even with "No project" open.
  if (reason === "remote" || reason === "noProject" || !workspacePath) {
    return (
      <SettingsNoProjectNotice testId="model-comparisons-unavailable">
        {reason === "remote"
          ? "Model comparisons run on this Mac only. Switch to a local workspace or project."
          : "Open a local workspace to compare models side by side."}
      </SettingsNoProjectNotice>
    );
  }
  return <ModelComparisonsEditor workspacePath={workspacePath} onOpenModels={onOpenModels} />;
}

type Pane = { kind: "new" } | { kind: "comparison"; id: string } | { kind: "leaderboard" };

function ModelComparisonsEditor({
  workspacePath,
  onOpenModels,
}: {
  workspacePath: string;
  onOpenModels?: () => void;
}) {
  const service = useOptionalServices()?.modelComparisonService ?? null;
  const confirm = useConfirmDialog();
  const modelRead = useModelSelectionView(workspacePath);
  const [summaries, setSummaries] = useState<ModelComparisonSummary[]>([]);
  const [pane, setPane] = useState<Pane>({ kind: "new" });
  // "Compare with…" in the model picker hands one model over once (row P2-3).
  const [preselect] = useState(() => consumePendingComparePreselect());
  // Studio's "Check or compare models" hands over two models and the mode once.
  const [pair] = useState(() => peekPendingComparePair());
  const [comparison, setComparison] = useState<ModelComparisonView | null>(null);
  const [board, setBoard] = useState<{ standings: ArenaStanding[]; votes: ArenaVoteRecord[] } | null>(null);
  const [presets, setPresets] = useState<ComparisonPreset[]>([]);

  const choices = useMemo<ComparisonModelChoice[]>(() => {
    if (modelRead.state.status !== "ready") return [];
    return modelRead.state.view.providers.flatMap((provider) => {
      const providerName = formatProviderDisplayName(provider.providerName?.trim() || provider.providerId);
      return provider.models.map((model) => {
        const modelName = formatModelDisplayName(model.modelId);
        return {
          id: `${provider.providerId}/${model.modelId}`,
          label: `${providerName} · ${modelName}`,
          providerName,
          modelName,
          reasoningLevels: model.config.optionSpecs?.reasoningLevel?.values ?? [],
        };
      });
    });
  }, [modelRead.state]);

  const openId = pane.kind === "comparison" ? pane.id : null;
  const openIdRef = useRef<string | null>(openId);
  openIdRef.current = openId;
  const openRequestGenRef = useRef(0);
  const refreshList = useCallback(async () => {
    if (!service) return;
    try {
      setSummaries((await service.listComparisons()).filter((summary) => !summary.councilPreset));
    } catch (error) {
      logger.warn("[model-comparisons] listing failed", error);
    }
  }, [service]);
  const refreshOpen = useCallback(async () => {
    const targetId = openId;
    if (!service || !targetId) return;
    const generation = ++openRequestGenRef.current;
    try {
      const next = await service.getComparison({ comparisonId: targetId });
      if (openIdRef.current !== targetId || openRequestGenRef.current !== generation) return;
      setComparison(next);
    } catch (error) {
      logger.warn("[model-comparisons] reading a comparison failed", error);
    }
  }, [openId, service]);

  useEffect(() => {
    void refreshList();
    if (service) void service.listPresets().then(setPresets, () => undefined);
  }, [refreshList, service]);
  useEffect(() => {
    openRequestGenRef.current += 1;
    setComparison(null);
    void refreshOpen();
  }, [refreshOpen]);
  useEffect(() => {
    if (!service) return;
    const subscription = service.onDidChangeComparison((change) => {
      void refreshList();
      if (change.comparisonId === openId) void refreshOpen();
    });
    return () => subscription.dispose();
  }, [openId, refreshList, refreshOpen, service]);
  useEffect(() => {
    if (!service || pane.kind !== "leaderboard") return;
    void service.leaderboard().then(setBoard, (error: unknown) => toast(describe(error), { variant: "warning" }));
  }, [pane.kind, service]);

  if (!service) {
    return <p className="text-ui-base text-foreground-subtle">This Host cannot run model comparisons.</p>;
  }

  return (
    <div className="max-w-3xl space-y-5" data-testid="model-comparisons">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-border pb-2.5">
        <div
          className="inline-flex items-center gap-1"
          role="tablist"
          aria-label="Compare models view"
        >
          <button
            type="button"
            role="tab"
            aria-selected={pane.kind === "new"}
            onClick={() => setPane({ kind: "new" })}
            className={`inline-flex h-7 items-center rounded-md px-2.5 text-ui-sm transition-colors ${
              pane.kind === "new"
                ? "bg-selected font-medium text-foreground"
                : "text-foreground-subtle hover:bg-hover hover:text-foreground"
            }`}
          >
            New comparison
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={pane.kind === "leaderboard"}
            onClick={() => setPane({ kind: "leaderboard" })}
            className={`inline-flex h-7 items-center rounded-md px-2.5 text-ui-sm transition-colors ${
              pane.kind === "leaderboard"
                ? "bg-selected font-medium text-foreground"
                : "text-foreground-subtle hover:bg-hover hover:text-foreground"
            }`}
          >
            Leaderboard
          </button>
        </div>
        {summaries.length === 0 && pane.kind !== "leaderboard" ? (
          <p data-testid="model-comparisons-empty" className="text-ui-sm text-foreground-subtle">
            No saved comparisons yet.
          </p>
        ) : summaries.length > 0 ? (
          <span className="text-ui-xs tabular-nums text-foreground-subtle">
            {summaries.length} saved {summaries.length === 1 ? "comparison" : "comparisons"}
          </span>
        ) : null}
      </div>

      {summaries.length > 0 ? (
        <ul className="flex flex-wrap gap-1.5" data-model-comparison-list="">
          {summaries.map((summary) => (
            <li key={summary.id}>
              <button
                type="button"
                className={`max-w-64 rounded-lg border px-2.5 py-1.5 text-left transition-colors hover:bg-hover ${
                  openId === summary.id ? "border-border bg-selected" : "border-border/70 bg-transparent"
                }`}
                onClick={() => setPane({ kind: "comparison", id: summary.id })}
              >
                <div className="truncate text-ui-base font-medium text-foreground">{summary.title || "New comparison"}</div>
                <div className="truncate text-ui-sm text-foreground-subtle">
                  {summary.mode === "blind" ? "Blind" : "Side by side"} ·{" "}
                  {summary.models ? summary.models.map((model) => comparisonModelLabel(model, choices)).join(", ") : "Hidden until you vote"}
                </div>
                <div className="text-ui-sm text-foreground-subtlest">{UPDATED_FORMAT.format(new Date(summary.updatedAt))}</div>
              </button>
            </li>
          ))}
        </ul>
      ) : null}

      <section className="min-w-0">
        {pane.kind === "new" ? (
          <NewComparisonForm
            choices={choices}
            pair={pair}
            preselect={preselect}
            presets={presets}
            onPresetsChange={setPresets}
            onOpenModels={onOpenModels}
            onCreate={async (mode, models, levels) => {
              try {
                const created = await service.createComparison({ mode, models, reasoningLevels: levels });
                await refreshList();
                setPane({ kind: "comparison", id: created.id });
              } catch (error) {
                toast(describe(error), { variant: "warning" });
              }
            }}
          />
        ) : null}
        {pane.kind === "leaderboard" ? (
          <div className="space-y-3">
            <h3 className="text-ui-lg font-medium text-foreground">Arena leaderboard</h3>
            {board && board.votes.length === 0 ? (
              <Empty
                icon={<TrophyIcon aria-hidden="true" />}
                title="No votes yet"
                description="Vote in a blind comparison and the local leaderboard builds itself."
                action={
                  <Button type="button" size="sm" variant="outline" onClick={() => setPane({ kind: "new" })}>
                    Start a blind comparison
                  </Button>
                }
              />
            ) : board ? (
              <ArenaLeaderboard
                standings={board.standings}
                votes={board.votes}
                choices={choices}
                onOpenComparison={(id) => setPane({ kind: "comparison", id })}
              />
            ) : (
              <p className="text-ui-sm text-foreground-subtle">Loading…</p>
            )}
          </div>
        ) : null}
        {pane.kind === "comparison" && comparison && comparison.id === openId ? (
          <ComparisonPane
            key={comparison.id}
            comparison={comparison}
            choices={choices}
            onSend={async (prompt) => {
              const targetId = comparison.id;
              await service.sendPrompt({ comparisonId: targetId, prompt, workspacePath });
              if (openIdRef.current === targetId) await refreshOpen();
            }}
            onStop={() => {
              const targetId = comparison.id;
              if (openIdRef.current === targetId) void service.stopTurn({ comparisonId: targetId });
            }}
            onVote={async (turnId, verdict, note) => {
              const targetId = comparison.id;
              try {
                const updated = await service.vote({ comparisonId: targetId, turnId, verdict, note });
                if (openIdRef.current === targetId) {
                  openRequestGenRef.current += 1;
                  setComparison(updated);
                }
              } catch (error) {
                if (openIdRef.current === targetId) toast(describe(error), { variant: "warning" });
              }
            }}
            onRunCouncil={async (turnId, chairModel) => {
              const targetId = comparison.id;
              try {
                const updated = await service.runCouncil({ comparisonId: targetId, turnId, chairModel, workspacePath });
                if (openIdRef.current === targetId) {
                  openRequestGenRef.current += 1;
                  setComparison(updated);
                }
              } catch (error) {
                if (openIdRef.current === targetId) toast(describe(error), { variant: "warning" });
              }
            }}
            onRename={async (title) => {
              const targetId = comparison.id;
              const updated = await service.renameComparison({ comparisonId: targetId, title });
              if (openIdRef.current === targetId) {
                openRequestGenRef.current += 1;
                setComparison(updated);
              }
            }}
            onDelete={async () => {
              const targetId = comparison.id;
              const label = comparison.title.trim() || "New comparison";
              const confirmed = await confirm({
                title: `Delete “${label}”?`,
                description: `Delete “${label}”? Its prompts, answers and votes are removed from this Mac. Votes leave the leaderboard.`,
                confirmLabel: "Delete",
              });
              if (!confirmed) return;
              await service.deleteComparison({ comparisonId: targetId });
              if (openIdRef.current === targetId) {
                openRequestGenRef.current += 1;
                setComparison(null);
                setPane({ kind: "new" });
              }
              await refreshList();
            }}
          />
        ) : null}
      </section>
    </div>
  );
}

function NewComparisonForm({
  choices,
  pair,
  preselect,
  presets,
  onPresetsChange,
  onOpenModels,
  onCreate,
}: {
  choices: readonly ComparisonModelChoice[];
  pair?: PendingComparePair | null;
  /** A model chosen elsewhere (the picker's "Compare with…"); selected once, when it is among the choices. */
  preselect?: string | null;
  presets: readonly ComparisonPreset[];
  onPresetsChange: (presets: ComparisonPreset[]) => void;
  onOpenModels?: () => void;
  onCreate: (mode: ModelComparisonMode, models: string[], levels: Array<string | null>) => Promise<void>;
}) {
  const service = useOptionalServices()?.modelComparisonService ?? null;
  const [mode, setMode] = useState<ModelComparisonMode>("side-by-side");
  const [selected, setSelected] = useState<string[]>([]);
  const [levels, setLevels] = useState<Record<string, string | null>>({});
  const [presetName, setPresetName] = useState("");
  const problem = comparisonSelectionProblem(mode, selected);
  const [preselectApplied, setPreselectApplied] = useState(false);
  const [pairApplied, setPairApplied] = useState(false);
  useEffect(() => {
    if (pairApplied || !pair) return;
    const chosen = pair.models.map((id) => choices.find((entry) => entry.id === id)).filter((entry): entry is ComparisonModelChoice => entry !== undefined);
    if (chosen.length !== pair.models.length) return;
    setPairApplied(true);
    clearPendingComparePair();
    setMode(pair.mode);
    setSelected(chosen.map((entry) => entry.id));
    setLevels((current) => ({ ...current, ...Object.fromEntries(chosen.map((entry) => [entry.id, defaultLevelFor(entry)])) }));
  }, [choices, pair, pairApplied]);
  useEffect(() => {
    if (preselectApplied || !preselect) return;
    const choice = choices.find((entry) => entry.id === preselect);
    if (!choice) return;
    setPreselectApplied(true);
    setSelected((current) => (current.includes(choice.id) ? current : [choice.id, ...current]));
    setLevels((current) => (current[choice.id] === undefined ? { ...current, [choice.id]: defaultLevelFor(choice) } : current));
  }, [choices, preselect, preselectApplied]);

  const toggle = (model: string, checked: boolean) => {
    setSelected((current) => (checked ? [...current, model] : current.filter((entry) => entry !== model)));
    if (checked && levels[model] === undefined) {
      setLevels((current) => ({ ...current, [model]: defaultLevelFor(choices.find((choice) => choice.id === model)) }));
    }
  };

  return (
    <div className="max-w-3xl space-y-5" data-model-comparison-new="">
      <div className="space-y-1">
        <h3 className="text-ui-lg font-medium text-foreground">Choose models to compare</h3>
        <p className="max-w-[70ch] text-ui-sm leading-5 text-foreground-subtle">
          Send the same prompt to several configured models and compare their replies side by side, or
          vote blind to build your local leaderboard.
        </p>
      </div>
      <SegmentedControl
        value={mode}
        onValueChange={setMode}
        label="Comparison mode"
        options={[
          { value: "side-by-side", label: "Side by side (2–4)" },
          { value: "blind", label: "Blind arena (2)" },
        ]}
      />
      {presets.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2 text-ui-sm">
          <span className="text-foreground-subtle">Presets:</span>
          {presets.map((preset) => (
            <span key={preset.id} className="flex items-center gap-1">
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={() => {
                  setMode(preset.mode);
                  setSelected(preset.models.filter((model) => choices.some((choice) => choice.id === model)));
                }}
              >
                {preset.name}
              </Button>
              <button
                type="button"
                aria-label={`Delete preset ${preset.name}`}
                className="text-foreground-subtlest hover:text-foreground"
                onClick={() => void service?.deletePreset({ presetId: preset.id }).then(onPresetsChange)}
              >
                <Trash2Icon className="size-3" aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      ) : null}
      {choices.length < 2 ? (
        <div className="flex flex-wrap items-center justify-between gap-3 border-y border-border/70 py-3" data-testid="model-comparisons-need-models">
          <div className="min-w-0 space-y-0.5">
            <div className="text-ui-base font-medium text-foreground">
              {choices.length === 0 ? "No models configured yet" : "Add one more model to compare"}
            </div>
            <p className="text-ui-sm text-foreground-subtle">
              {choices.length === 0
                ? "Add a local or cloud provider in Models to compare two or more models."
                : "You need at least two configured models to run a side-by-side or blind comparison."}
            </p>
          </div>
          {onOpenModels ? (
            <Button type="button" size="sm" variant="outline" onClick={onOpenModels} data-testid="model-comparisons-open-models">
              Add models
            </Button>
          ) : null}
        </div>
      ) : null}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
          <span>Available models</span>
          {choices.length > 0 ? (
            <span className="text-ui-xs tabular-nums text-foreground-subtlest">
              {selected.length} selected
            </span>
          ) : null}
        </div>
        {choices.length > 0 ? (
          <ul className="max-h-72 space-y-1 overflow-auto pr-1">
            {choices.map((choice) => {
              const checked = selected.includes(choice.id);
              return (
                <li key={choice.id} className="flex items-center gap-2 text-ui-base">
                  <label
                    className={`-mx-2.5 flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-lg border px-2.5 py-1.5 transition-colors ${
                      checked
                        ? "border-border-hover bg-card text-foreground shadow-xs dark:bg-selected dark:shadow-none"
                        : "border-transparent bg-transparent text-foreground hover:bg-hover"
                    }`}
                  >
                    <Checkbox
                      data-choice-id={choice.id}
                      aria-label={choice.label}
                      checked={checked}
                      onCheckedChange={(value) => toggle(choice.id, value === true)}
                    />
                    <ModelMark
                      label={choice.modelName ?? choice.label}
                      providerLabel={choice.providerName}
                      className="size-4 shrink-0"
                    />
                    <span className="min-w-0 flex-1" title={choice.id}>
                      {choice.providerName && choice.modelName ? (
                        <>
                          <span className="block truncate font-mono text-ui-base font-medium text-foreground">{choice.modelName}</span>
                          <span className="block truncate text-ui-sm text-foreground-subtle">{choice.providerName}</span>
                        </>
                      ) : (
                        <span className="block truncate font-mono text-ui-base font-medium text-foreground">{choice.label}</span>
                      )}
                    </span>
                  </label>
                  {checked && choice.reasoningLevels.length > 1 ? (
                    <Select
                      value={levels[choice.id] ?? choice.reasoningLevels[0]!}
                      onValueChange={(value) => setLevels((current) => ({ ...current, [choice.id]: value }))}
                    >
                      <SelectTrigger className="h-7 w-32 shrink-0" aria-label={`Reasoning level of ${choice.label}`}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {choice.reasoningLevels.map((level) => (
                          <SelectItem key={level} value={level}>
                            {level}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  ) : null}
                </li>
              );
            })}
          </ul>
        ) : null}
      </div>
      {problem && choices.length >= 2 ? (
        <p className="text-ui-sm text-foreground-subtle" role="status">{problem}</p>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border/70 pt-3">
        <Button
          type="button"
          disabled={problem !== null}
          data-model-comparison-create=""
          onClick={() => void onCreate(mode, selected, selected.map((model) => levels[model] ?? null))}
        >
          Start comparison
        </Button>
        {choices.length >= 2 ? (
          <div className="flex flex-wrap items-center gap-2">
            <Input
              className="h-8 w-44"
              placeholder="Preset name"
              aria-label="Preset name"
              disabled={problem !== null}
              value={presetName}
              maxLength={80}
              onChange={(event) => setPresetName(event.target.value)}
            />
            <Button
              type="button"
              variant="outline"
              size="default"
              disabled={problem !== null || !presetName.trim()}
              onClick={() =>
                void service
                  ?.savePreset({ name: presetName, mode, models: selected })
                  .then((next) => {
                    onPresetsChange(next);
                    setPresetName("");
                  })
                  .catch((error: unknown) => toast(describe(error), { variant: "warning" }))
              }
            >
              Save preset
            </Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}
