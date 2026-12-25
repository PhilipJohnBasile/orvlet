// Settings → Appearance → File editor → Compare completion models (row 1716;
// specs/inline-completion-comparison.md): choose two or more local fill-in-the-middle models of one
// prompt family, register the comparison (the hole set from the project's last commit and the rule
// are frozen), run it once, and read per-bin exact match with bootstrap intervals and the registered
// decision. The Local Host owns the files and the run; this view keeps only the last state it read.
import { useCallback, useEffect, useMemo, useState } from "react";
import type { FimComparisonModelOption, FimComparisonState } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useFileEditorSettings } from "@/lib/fileEditorSettings.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { fimComparisonRows, fimDecisionText, fimModelKey } from "@/settings/fimComparisonText.js";

const PER_BIN_OPTIONS = [10, 25, 50, 100];

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

export function FimComparisonSettingsGroup({ workspace }: { workspace: { workspacePath: string; workspaceIdentity?: string } | null }) {
  const service = useOptionalBaseWorkspaceServices()?.editorCompletionService ?? null;
  const completionModel = useFileEditorSettings((state) => state.settings.completionModel);
  const [models, setModels] = useState<FimComparisonModelOption[] | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [perBin, setPerBin] = useState(25);
  const [state, setState] = useState<FimComparisonState>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    if (!service || !workspace) return;
    try {
      const [options, current] = await Promise.all([service.listFimComparisonModels(), service.getFimComparison(workspace)]);
      setModels(options);
      setState(current);
    } catch (nextError) {
      setError(errorText(nextError));
    }
  }, [service, workspace]);
  useEffect(() => {
    void refresh();
    // A dedicated model can be registered while this settings group is already open.
  }, [refresh, completionModel]);
  // While a run is in progress, re-read its progress every two seconds.
  useEffect(() => {
    if (!state.running || !service || !workspace) return;
    const timer = setInterval(() => void service.getFimComparison(workspace).then(setState, () => undefined), 2_000);
    return () => clearInterval(timer);
  }, [service, state.running, workspace]);

  const eligible = useMemo(() => (models ?? []).filter((model) => model.format), [models]);
  const chosen = eligible.filter((model) => selected.includes(fimModelKey(model)));
  const formats = new Set(chosen.map((model) => model.format));

  const act = async (work: () => Promise<FimComparisonState>, label: string) => {
    setBusy(true);
    setError(null);
    try {
      setState(await work());
    } catch (nextError) {
      logger.warn(`[fim-comparison] ${label} failed`, { error: errorText(nextError) });
      setError(errorText(nextError));
    } finally {
      setBusy(false);
    }
  };

  if (!workspace) {
    return null;
  }
  const rows = state.results ? fimComparisonRows(state.results) : [];
  return (
    <div className="min-w-0 space-y-3" data-testid="fim-comparison-settings">
      <div>
        <h3 className="text-ui-lg font-semibold text-foreground">Compare completion models</h3>
        <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
          Cut fill-in-the-middle holes from this project&apos;s last commit, freeze them and the rule for picking a model, then run every chosen
          local model on the same holes with the same prompt format and greedy decoding. Nothing leaves this Mac.
        </p>
      </div>
      <SettingsGroupCard>
        <SettingsRow
          label="Models"
          description="The first chosen model is the baseline. Only Wisp and supported Qwen, DeepSeek or StarCoder coder models on a keyless local server or the Orvlet Engine can take part, all of one family."
          controlLayout="stacked"
          control={
            <ul className="flex flex-col gap-1" data-testid="fim-comparison-models">
              {models === null ? <li className="text-ui-sm text-foreground-subtle">Reading the installed models…</li> : null}
              {models?.length === 0 ? <li className="text-ui-sm text-foreground-subtle">No models are configured.</li> : null}
              {(models ?? []).map((model) => {
                const key = fimModelKey(model);
                const order = selected.indexOf(key);
                return (
                  <li key={key} className="flex min-w-0 items-center gap-2">
                    <Checkbox
                      id={`fim-model-${key}`}
                      checked={order >= 0}
                      disabled={!model.format || busy}
                      aria-label={`${model.modelId} (${model.providerName})`}
                      onCheckedChange={(checked) => setSelected((current) => (checked ? [...current, key] : current.filter((value) => value !== key)))}
                    />
                    <label htmlFor={`fim-model-${key}`} className="min-w-0 flex-1 truncate text-ui-sm text-foreground" title={model.unavailableReason}>
                      {model.modelId} · {model.providerName}
                      {model.format ? ` · ${model.format}` : ` · ${model.unavailableReason ?? "not available"}`}
                      {order === 0 ? " · baseline" : ""}
                    </label>
                  </li>
                );
              })}
            </ul>
          }
        />
        <SettingsRow
          label="Holes per length"
          description="Four lengths (about 8, 16, 32 and 64 tokens); each gets this many holes, one per file at most."
          control={
            <Select value={String(perBin)} onValueChange={(value) => setPerBin(Number(value))}>
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Holes per length">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {PER_BIN_OPTIONS.map((value) => (
                  <SelectItem key={value} value={String(value)}>
                    {value}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingsRow
          label="Register"
          description={
            state.contract
              ? `Registered ${new Date(state.contract.registeredAt).toLocaleString()}: ${state.contract.holes} holes from ${state.contract.files} files at ${state.contract.commit.slice(0, 10)}, ${state.contract.models.map((model) => model.modelId).join(" vs ")} (${state.contract.format}). Rule ${state.contractHash?.slice(0, 12)}.`
              : "Freeze the holes and the rule before any completion is requested."
          }
          control={
            <Button
              type="button"
              variant="outline"
              size="sm"
              data-testid="fim-comparison-register"
              disabled={busy || Boolean(state.running) || chosen.length < 2 || formats.size !== 1}
              onClick={() =>
                void act(
                  () => service!.registerFimComparison({ ...workspace, models: chosen.map((model) => ({ providerId: model.providerId, modelId: model.modelId })), perBin, ...(state.results ? { startNew: true } : {}) }),
                  "register",
                )
              }
            >
              {state.results ? "Start a new comparison" : "Register"}
            </Button>
          }
        />
        <SettingsRow
          label="Run"
          description={
            state.running
              ? `Running: ${state.running.done} of ${state.running.total} completions.`
              : state.results
                ? "This comparison has run; its rule and holes can no longer change."
                : "Each model completes every hole once, one request at a time."
          }
          control={
            state.running ? (
              <Button type="button" variant="ghost" size="sm" onClick={() => void service!.cancelFimComparison(workspace).then(refresh)} data-testid="fim-comparison-stop">
                Stop
              </Button>
            ) : (
              <Button
                type="button"
                variant="outline"
                size="sm"
                data-testid="fim-comparison-run"
                disabled={busy || !state.contractHash || Boolean(state.results)}
                onClick={() => {
                  setState((current) => ({ ...current, running: { done: 0, total: (current.contract?.holes ?? 0) * (current.contract?.models.length ?? 0) } }));
                  void act(() => service!.runFimComparison({ ...workspace, contractHash: state.contractHash! }), "run");
                }}
              >
                Run
              </Button>
            )
          }
        />
      </SettingsGroupCard>
      {error ? <p className="text-ui-sm text-destructive" data-testid="fim-comparison-error">{error}</p> : null}
      {state.error ? <p className="text-ui-sm text-destructive">{state.error}</p> : null}
      {state.results ? (
        <section className="flex flex-col gap-2" data-testid="fim-comparison-results">
          <p className="text-ui-base font-medium text-foreground" data-testid="fim-comparison-decision">
            {fimDecisionText(state.results)}
          </p>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-ui-sm">
              <thead>
                <tr className="text-foreground-subtle">
                  {["Model", ...rows[0]!.cells.map((cell) => cell.label)].map((label) => (
                    <th key={label} className="px-2 py-1 font-medium">
                      {label}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {rows.map((row) => (
                  <tr key={row.model} className="border-t border-border">
                    <td className="px-2 py-1 font-mono text-foreground">{row.model}</td>
                    {row.cells.map((cell) => (
                      <td key={cell.label} className="px-2 py-1 tabular-nums text-foreground">
                        {cell.text}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="text-ui-sm text-foreground-subtle">
            Exact match at the hole&apos;s length; the ranges are 95% intervals from resampling the project&apos;s files ({state.contract?.bootstrap.samples} resamples, seed{" "}
            {state.contract?.bootstrap.seed}).
          </p>
        </section>
      ) : null}
    </div>
  );
}
