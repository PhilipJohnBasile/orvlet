// `/moa <prompt>` (specs/mixture-of-agents.md): choose proposer models, an aggregator and a budget,
// then ask the proposers in parallel and have the aggregator synthesize one answer. Every request is
// the workspace's one-shot text generation with no tools. Closing a running mixture stops it.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LoaderIcon, SquareIcon } from "lucide-react";
import { formatModelDisplayName } from "@orvlet/shared";
import { formatCostUsd } from "@orvlet/shared/model-cost";
import type { ModelPriceData } from "@orvlet/shared/model-config";
import {
  MOA_AGGREGATOR_TOKENS,
  MOA_MAX_PROPOSERS,
  MOA_MIN_PROPOSERS,
  MOA_PROPOSER_TOKENS,
  moaModelKey,
  runMixtureOfAgents,
  summarizeMoaRun,
  validateMoaRequest,
  type MoaCallState,
  type MoaModelInfo,
  type MoaModelRef,
  type MoaRequest,
  type MoaRunState,
} from "@orvlet/shared/mixture-of-agents";
import type { ModelSelectionView } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import { toast } from "@/components/ui/toast.js";
import { useModelSelectionServiceView } from "@/hooks/useModelSelectionView.js";
import { useWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { logger } from "@/logger.js";
import type { EvidenceWorkspaceTarget } from "@/attempts/evidenceRequests.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

const REMEMBERED_KEY = "orvlet-moa-last-choice";
const GENERATE_TIMEOUT_MS = 180_000;

interface RememberedChoice {
  proposers?: string[];
  aggregator?: string;
}

function readRemembered(): RememberedChoice {
  try {
    const raw = window.localStorage.getItem(REMEMBERED_KEY);
    const parsed = raw ? (JSON.parse(raw) as unknown) : null;
    if (!parsed || typeof parsed !== "object") return {};
    const record = parsed as Record<string, unknown>;
    return {
      ...(Array.isArray(record.proposers) ? { proposers: record.proposers.filter((item): item is string => typeof item === "string") } : {}),
      ...(typeof record.aggregator === "string" ? { aggregator: record.aggregator } : {}),
    };
  } catch {
    return {};
  }
}

function writeRemembered(choice: RememberedChoice): void {
  try {
    window.localStorage.setItem(REMEMBERED_KEY, JSON.stringify(choice));
  } catch {
    // Remembering the choice is a convenience; the run does not depend on it.
  }
}

/**
 * The reasoning level a MoA request uses for a model: its "default" level when it offers one, else
 * the first level it lists (workspace text generation requires a level).
 */
export function moaReasoningLevel(view: ModelSelectionView | null, model: { providerId: string; modelId: string }): string | undefined {
  const config = view?.providers
    .find((provider) => String(provider.providerId) === model.providerId)
    ?.models.find((candidate) => String(candidate.modelId) === model.modelId)?.config as
    | { optionSpecs?: { reasoningLevel?: { values?: readonly string[] } | null } | null }
    | undefined;
  const values = config?.optionSpecs?.reasoningLevel?.values ?? [];
  return values.includes("default") ? "default" : values[0];
}

/** Configured, enabled models with their price and a readable label. */
export function moaModelInfos(view: ModelSelectionView | null): MoaModelInfo[] {
  if (!view) return [];
  return view.providers.flatMap((provider) =>
    provider.models
      .filter((model) => model.config.enabled !== false)
      .map((model) => {
        const price = (model.config as { properties?: { price?: ModelPriceData | null } | null }).properties?.price;
        return {
          providerId: String(provider.providerId),
          modelId: String(model.modelId),
          label: `${provider.providerName ?? provider.providerId} · ${formatModelDisplayName(model.modelId)}`,
          ...(price ? { price } : {}),
        };
      }),
  );
}

function statusText(call: MoaCallState): string {
  switch (call.status) {
    case "waiting":
      return "Waiting";
    case "running":
      return "Answering";
    case "done":
      return "Answered";
    case "failed":
      return "Failed";
    case "skipped":
      return "Not requested";
  }
}

function usageText(call: MoaCallState): string | null {
  if (!call.usage) return null;
  return `${call.usage.inputTokens.toLocaleString("en-US")} in · ${call.usage.outputTokens.toLocaleString("en-US")} out · ${formatCostUsd(call.costUsd)}`;
}

export function MixtureOfAgentsDialog({
  target,
  prompt: initialPrompt,
  proposers: initialProposers,
  aggregator: initialAggregator,
  currentModel,
  onClose,
}: {
  target: EvidenceWorkspaceTarget;
  prompt: string;
  proposers?: MoaModelRef[];
  aggregator?: MoaModelRef;
  currentModel?: MoaModelRef;
  onClose: () => void;
}) {
  const services = useWorkspaceServices(target.workspacePath, target.remoteSessionId, target.workspaceIdentity);
  const modelRead = useModelSelectionServiceView(services.modelSelectionService ?? null);
  const view = modelRead.state.status === "ready" ? modelRead.state.view : null;
  const models = useMemo(() => moaModelInfos(view), [view]);
  const labelOf = useCallback(
    (model: MoaModelRef) => models.find((candidate) => moaModelKey(candidate) === moaModelKey(model))?.label ?? moaModelKey(model),
    [models],
  );

  const [prompt, setPrompt] = useState(initialPrompt);
  const [proposerKeys, setProposerKeys] = useState<string[] | null>(null);
  const [aggregatorKey, setAggregatorKey] = useState<string | null>(null);
  const [proposerTokens, setProposerTokens] = useState(String(MOA_PROPOSER_TOKENS.default));
  const [aggregatorTokens, setAggregatorTokens] = useState(String(MOA_AGGREGATOR_TOKENS.default));
  const [costLimit, setCostLimit] = useState("");
  const [run, setRun] = useState<MoaRunState | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  // Defaults once the models are known: flags, else the remembered choice, else nothing.
  useEffect(() => {
    if (models.length === 0 || proposerKeys !== null) return;
    const known = new Set(models.map(moaModelKey));
    const remembered = readRemembered();
    const proposers = initialProposers?.map(moaModelKey) ?? remembered.proposers ?? [];
    setProposerKeys(proposers.filter((key) => known.has(key)).slice(0, MOA_MAX_PROPOSERS));
    const aggregator = [
      initialAggregator ? moaModelKey(initialAggregator) : undefined,
      remembered.aggregator,
      currentModel ? moaModelKey(currentModel) : undefined,
      models[0] ? moaModelKey(models[0]) : undefined,
    ].find((key) => key !== undefined && known.has(key));
    setAggregatorKey(aggregator ?? null);
  }, [currentModel, initialAggregator, initialProposers, models, proposerKeys]);

  const request = useMemo((): MoaRequest | null => {
    const find = (key: string) => models.find((model) => moaModelKey(model) === key);
    const aggregator = aggregatorKey ? find(aggregatorKey) : undefined;
    if (!aggregator) return null;
    const limit = costLimit.trim() ? Number(costLimit) : undefined;
    return {
      prompt,
      proposers: (proposerKeys ?? []).flatMap((key) => {
        const model = find(key);
        return model ? [{ providerId: model.providerId, modelId: model.modelId }] : [];
      }),
      aggregator: { providerId: aggregator.providerId, modelId: aggregator.modelId },
      proposerMaxOutputTokens: Number(proposerTokens),
      aggregatorMaxOutputTokens: Number(aggregatorTokens),
      ...(limit === undefined ? {} : { costLimitUsd: limit }),
    };
  }, [aggregatorKey, aggregatorTokens, costLimit, models, prompt, proposerKeys, proposerTokens]);
  const invalid = request ? validateMoaRequest(request) : "Choose the aggregator model.";
  const running = run?.status === "running";

  const start = useCallback(() => {
    if (!request || validateMoaRequest(request)) return;
    const agent = services.orvletAgentService;
    const controller = new AbortController();
    abortRef.current?.abort();
    abortRef.current = controller;
    writeRemembered({ proposers: request.proposers.map(moaModelKey), aggregator: moaModelKey(request.aggregator) });
    logger.info("[moa] run started", { proposerCount: request.proposers.length });
    void runMixtureOfAgents({
      request,
      models,
      signal: controller.signal,
      onUpdate: (state) => {
        if (abortRef.current === controller || state.status === "stopped") setRun(state);
      },
      generate: async (call) => {
        const result = await agent.generateWorkspaceText({
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          ...(target.remoteSessionId ? { remoteSessionId: target.remoteSessionId } : {}),
          selection: (() => {
            const level = moaReasoningLevel(view, call.selection);
            return { ...call.selection, ...(level ? { options: { reasoningLevel: level } } : {}) };
          })(),
          messages: call.messages,
          querySource: call.querySource,
          maxOutputTokens: call.maxOutputTokens,
          requestTimeoutMs: GENERATE_TIMEOUT_MS,
        });
        return { text: result.text, ...(result.usage ? { usage: result.usage } : {}) };
      },
    }).then(
      (state) => logger.info("[moa] run finished", { status: state.status }),
      (error: unknown) => toast(getErrorMessage(error)),
    );
  }, [models, request, services.orvletAgentService, target.remoteSessionId, target.workspaceIdentity, target.workspacePath, view]);

  const stop = useCallback(() => abortRef.current?.abort(), []);
  useEffect(() => () => abortRef.current?.abort(), []);

  const toggleProposer = (key: string, checked: boolean) =>
    setProposerKeys((current) => {
      const list = current ?? [];
      if (checked) return list.includes(key) || list.length >= MOA_MAX_PROPOSERS ? list : [...list, key];
      return list.filter((candidate) => candidate !== key);
    });

  const totals = run ? summarizeMoaRun(run) : null;
  const answer = run?.aggregator.status === "done" ? (run.aggregator.text ?? "") : "";

  return (
    <Dialog open onOpenChange={(open) => (!open ? onClose() : undefined)}>
      <DialogContent className="max-h-[90vh] gap-3 overflow-y-auto sm:max-w-3xl" data-testid="moa-dialog">
        <DialogHeader>
          <DialogTitle>Mixture of agents</DialogTitle>
          <DialogDescription>
            Several models answer the question in parallel, then one model writes a single answer from theirs. None of
            them can use tools or read files.
          </DialogDescription>
        </DialogHeader>
        <label className="flex flex-col gap-1 text-ui-sm">
          <span className="font-medium">Question</span>
          <Textarea value={prompt} disabled={running} rows={3} onChange={(event) => setPrompt(event.target.value)} />
        </label>
        <fieldset className="flex flex-col gap-1 text-ui-sm" disabled={running}>
          <legend className="font-medium">
            Proposers ({MOA_MIN_PROPOSERS}–{MOA_MAX_PROPOSERS})
          </legend>
          {modelRead.state.status === "loading" ? <p className="text-muted-foreground">Loading models…</p> : null}
          {models.map((model) => {
            const key = moaModelKey(model);
            return (
              <label key={key} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  checked={(proposerKeys ?? []).includes(key)}
                  onChange={(event) => toggleProposer(key, event.target.checked)}
                />
                <span>{model.label}</span>
              </label>
            );
          })}
        </fieldset>
        <label className="flex flex-col gap-1 text-ui-sm">
          <span className="font-medium">Aggregator</span>
          <Select value={toSelectValue(aggregatorKey ?? "")} disabled={running} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setAggregatorKey(nextValue || null); }}>
<SelectTrigger size="default" className="h-7 text-ui-sm" aria-label="Aggregator model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose a model</SelectItem>
            {models.map((model) => (
              <SelectItem value={moaModelKey(model)} key={moaModelKey(model)}>
                {model.label}
              </SelectItem>
            ))}
          </SelectContent>
</Select>
        </label>
        <div className="grid grid-cols-1 gap-2 text-ui-sm sm:grid-cols-3">
          <label className="flex flex-col gap-1">
            <span className="font-medium">Max tokens per answer</span>
            <Input inputMode="numeric" value={proposerTokens} disabled={running} onChange={(event) => setProposerTokens(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Max tokens for the synthesis</span>
            <Input inputMode="numeric" value={aggregatorTokens} disabled={running} onChange={(event) => setAggregatorTokens(event.target.value)} />
          </label>
          <label className="flex flex-col gap-1">
            <span className="font-medium">Cost limit (USD, optional)</span>
            <Input inputMode="decimal" value={costLimit} disabled={running} placeholder="None" onChange={(event) => setCostLimit(event.target.value)} />
          </label>
        </div>
        <p className="text-ui-xs text-muted-foreground" data-testid="moa-budget">
          At most {(proposerKeys?.length ?? 0) + 1} requests: each answer up to {proposerTokens || "?"} output tokens, the
          synthesis up to {aggregatorTokens || "?"}.
        </p>
        {invalid && !running ? <p className="text-ui-sm text-warning">{invalid}</p> : null}
        <div className="flex gap-2">
          {running ? (
            <Button variant="outline" onClick={stop} data-testid="moa-stop">
              <SquareIcon className="size-3.5" /> Stop
            </Button>
          ) : (
            <Button disabled={Boolean(invalid)} onClick={start} data-testid="moa-run">
              {run ? "Run again" : "Run"}
            </Button>
          )}
          <Button variant="ghost" onClick={onClose}>
            {run && !running ? "Close" : "Cancel"}
          </Button>
        </div>
        {run ? (
          <section className="flex flex-col gap-2" aria-label="Results" data-testid="moa-results">
            {run.proposers.map((call, index) => (
              <div key={`${moaModelKey(call.model)}:${index}`} className="rounded-md border border-border p-2" data-testid="moa-proposer">
                <div className="flex flex-wrap items-center gap-2 text-ui-sm">
                  {call.status === "running" ? <LoaderIcon className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                  <span className="font-medium">{labelOf(call.model)}</span>
                  <span className="text-muted-foreground">{statusText(call)}</span>
                  {usageText(call) ? <span className="text-muted-foreground">{usageText(call)}</span> : null}
                </div>
                {call.error ? <p className="text-ui-sm text-warning">{call.error}</p> : null}
                {call.text ? (
                  <details className="mt-1 text-ui-sm">
                    <summary className="cursor-pointer text-muted-foreground">Show answer</summary>
                    <div className="mt-1 whitespace-pre-wrap break-words">{call.text}</div>
                  </details>
                ) : null}
              </div>
            ))}
            <div className="rounded-md border border-border p-2" data-testid="moa-aggregator">
              <div className="flex flex-wrap items-center gap-2 text-ui-sm">
                {run.aggregator.status === "running" ? <LoaderIcon className="size-3.5 animate-spin" aria-hidden="true" /> : null}
                <span className="font-medium">Synthesis · {labelOf(run.aggregator.model)}</span>
                <span className="text-muted-foreground">{statusText(run.aggregator)}</span>
                {usageText(run.aggregator) ? <span className="text-muted-foreground">{usageText(run.aggregator)}</span> : null}
              </div>
              {run.aggregator.error ? <p className="text-ui-sm text-warning">{run.aggregator.error}</p> : null}
              {answer ? (
                <>
                  <div className="mt-1 whitespace-pre-wrap break-words text-ui-base" data-testid="moa-answer">
                    {answer}
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    className="mt-2"
                    onClick={() => {
                      void navigator.clipboard.writeText(answer).then(
                        () => toast("Answer copied."),
                        () => toast("Could not copy the answer."),
                      );
                    }}
                  >
                    Copy answer
                  </Button>
                </>
              ) : null}
            </div>
            {run.note ? <p className="text-ui-sm text-muted-foreground">{run.note}</p> : null}
            {totals ? (
              <p className="text-ui-sm" data-testid="moa-total">
                Total: {totals.requests} requests · {totals.inputTokens.toLocaleString("en-US")} input and{" "}
                {totals.outputTokens.toLocaleString("en-US")} output tokens ·{" "}
                {formatCostUsd(totals.costUsd, { partial: totals.partial })}
              </p>
            ) : null}
          </section>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
