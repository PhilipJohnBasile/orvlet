/**
 * Train → Model Studio (specs/model-studio-workspace-row2822.md, -build-plan-row2823.md, -lineage-row2815.md): one place
 * for a project's data, runs, models, evals and registry entries with the next step for each, this Mac's memory and the
 * engine's use, a plan built from a goal in words, and the lineage of every adapter with replay.
 */
import { useCallback, useEffect, useState } from "react";
import { scrollBehavior } from "@/hooks/usePrefersReducedMotion.js";
import { Loader2Icon } from "lucide-react";
import {
  buildStudioWorkspace,
  describeStudioResources,
  LICENCE_USES,
  USE_LABEL,
  type BuildPlan,
  type OrvletEngineModel,
  type BundleInspection,
  type BundleResult,
  type LicenceUse,
  type LicenceVerdict,
  type LineageGraph,
  type ReplayVerdict,
  type StudioResources,
  type StudioSection,
  type TrainingStateView,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { TrainStudioFineTuneApi } from "./TrainStudioFineTuneApiRow2813.js";
import { TrainStudioTogether } from "./TrainStudioTogetherRow2812.js";
import { TrainStudioXtok } from "./TrainStudioXtokRow2820.js";
import { TrainStudioDirection } from "./TrainStudioDirectionRow2806.js";
import { TrainStudioJudge } from "./TrainStudioJudgeRow2819.js";
import { TrainStudioBenchmark } from "./TrainStudioBenchmarkRow2818.js";
import { TrainStudioOptimize } from "./TrainStudioOptimizeV830.js";
import { TrainStudioVerifiedData } from "./TrainStudioVerifiedDataRow2742.js";
import { TrainStudioAsyncRl } from "./TrainStudioAsyncRlRow2821.js";
import { TrainStudioBlindPanel } from "./TrainStudioBlindPanelRow2734.js";
import { TrainStudioRoute } from "./TrainStudioRouteRow2825.js";
import { TrainStudioSoup } from "./TrainStudioSoupRow2824.js";
import { TrainBundleRegistry } from "./TrainBundleRegistry.js";
import type { TrainCall } from "./trainCall.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

const SECTION_HINT: Record<string, string> = {
  data: "Datasets your jobs used",
  runs: "Fine-tunes, exports and other jobs",
  models: "Adapters and the models made from them",
  evals: "Held-out evaluations",
  registry: "Registry stages",
};

function goTo(anchor: string) {
  const element = document.querySelector(`[data-testid="${anchor}"]`);
  element?.scrollIntoView?.({ behavior: scrollBehavior(), block: "start" });
}

export function TrainStudioCard({ state, models, call }: { state: TrainingStateView; models: readonly OrvletEngineModel[]; call: TrainCall }) {
  const sections: StudioSection[] = buildStudioWorkspace(state);
  const [resources, setResources] = useState<StudioResources | undefined>();
  const [goal, setGoal] = useState("");
  const [plan, setPlan] = useState<BuildPlan | undefined>();
  const [focus, setFocus] = useState<string>("");
  const [lineage, setLineage] = useState<{ graph: LineageGraph; replays: readonly ReplayVerdict[] } | undefined>();
  const platform = usePlatform();
  const [bundle, setBundle] = useState<{ note: string; ok: boolean } | undefined>();
  const [inspection, setInspection] = useState<BundleInspection | undefined>();
  const [use, setUse] = useState<LicenceUse>("personal");
  const [card, setCard] = useState<{ markdown: string; path: string; verdict: LicenceVerdict } | undefined>();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    const read = () => void call({ op: "studioResources" }).then((result) => { if (!cancelled && result.studioResources) setResources(result.studioResources); }).catch(() => undefined);
    read();
    const timer = setInterval(read, 5000);
    return () => { cancelled = true; clearInterval(timer); };
  }, [call]);

  const loadLineage = useCallback(async (adapterId: string) => {
    const result = await call({ op: "lineageGraph", ...(adapterId ? { adapterId } : {}) });
    if (result.lineage) setLineage(result.lineage);
  }, [call]);
  useEffect(() => { if (focus) void loadLineage(focus).catch(() => undefined); else setLineage(undefined); }, [focus, loadLineage, state.jobs.length]);
  const pendingReplay = state.jobs.some((job) => job.name.endsWith("-replay") && job.state !== "completed" && job.state !== "failed" && job.state !== "stopped");
  useEffect(() => {
    if (!focus) return;
    const timer = setInterval(() => void loadLineage(focus).catch(() => undefined), pendingReplay ? 2000 : 8000);
    return () => clearInterval(timer);
  }, [focus, loadLineage, pendingReplay]);

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(null);
    try { await work(); } catch (failure) { setError(failure instanceof Error ? failure.message : String(failure)); } finally { setBusy(null); }
  };
  useEffect(() => {
    void call({ op: "getLicenceUse" }).then((result) => { if (result.licenceUse) setUse(result.licenceUse); }).catch(() => undefined);
  }, [call]);
  const changeUse = (next: LicenceUse) => run("use", async () => {
    const result = await call({ op: "setLicenceUse", use: next });
    if (!result.ok) throw new Error(result.error ?? "The setting was not saved.");
    if (result.licenceUse) setUse(result.licenceUse);
    setCard(undefined);
  });
  const makeCard = (adapterId: string) => run("card", async () => {
    const result = await call({ op: "modelCard", adapterId });
    if (!result.ok || !result.modelCard) throw new Error(result.error ?? "No card was made.");
    setCard(result.modelCard);
  });
  const describeBundle = (verb: string, result: BundleResult) =>
    `${verb} ${result.name} (${result.kind}, ${result.files} files, ${(result.bytes / 1024 ** 2).toFixed(1)} MB), signed by ${result.signerFingerprint.slice(0, 16)}…${result.omitted.length ? ` Not included: ${result.omitted.join("; ")}.` : ""}${result.importedTo ? ` Now at ${result.importedTo}.` : ` Saved at ${result.path}.`}`;
  const publish = (adapterId: string, kind: "folder" | "registry") => run("publish", async () => {
    const path = await platform.selectDirectory();
    if (!path) return;
    const result = await call({ op: "publishBundle", source: { kind: "adapter", id: adapterId }, destination: { kind, path } });
    if (!result.ok || !result.studioBundle) throw new Error(result.error ?? "The bundle was not published.");
    setBundle({ ok: true, note: describeBundle("Published", result.studioBundle) });
  });
  const importBundle = (trustSigner: boolean, known?: string) => run("import", async () => {
    const path = known ?? (await platform.selectDirectory());
    if (!path) return;
    const checked = await call({ op: "inspectBundle", path });
    setInspection(checked.bundleInspection);
    if (!checked.bundleInspection?.ok) { setBundle({ ok: false, note: `Not imported: ${checked.bundleInspection?.problems.join(" ") ?? checked.error ?? "unreadable bundle"}` }); return; }
    if (!checked.bundleInspection.signerTrusted && !trustSigner) { setBundle({ ok: false, note: `Signed by an unknown signer (${checked.bundleInspection.signerFingerprint?.slice(0, 16)}…). Choose "Trust this signer and import" to continue.` }); return; }
    const result = await call({ op: "importBundle", path, trustSigner });
    if (!result.ok || !result.studioBundle) throw new Error(result.error ?? "The bundle was not imported.");
    setInspection(undefined);
    setBundle({ ok: true, note: describeBundle("Imported", result.studioBundle) });
  });
  const makePlan = () => run("plan", async () => {
    const result = await call({ op: "buildPlan", goal });
    if (!result.ok || !result.buildPlan) throw new Error(result.error ?? "No plan was made.");
    setPlan(result.buildPlan);
  });
  const replay = (jobId: string) => run(`replay-${jobId}`, async () => {
    const result = await call({ op: "replayStep", jobId });
    if (!result.ok) throw new Error(result.error ?? "The replay did not start.");
    if (result.lineage) setLineage(result.lineage);
  });

  return (
    <SettingsGroupCard>
      <div className="space-y-4 px-4 py-3" data-testid="train-studio">
        <div className="text-ui-sm font-medium text-foreground">Model Studio</div>
        {resources ? (
          <ul className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-studio-resources">
            {describeStudioResources(resources).map((line) => <li key={line}>{line}</li>)}
          </ul>
        ) : null}

        <div className="space-y-2" data-testid="train-studio-plan">
          <div className="flex flex-wrap items-end gap-2">
            <label className="flex min-w-72 flex-1 flex-col gap-1 text-ui-xs text-foreground-subtle">
              What do you want to do?
              <Input value={goal} aria-label="Model goal" placeholder="Make it better at answering our support tickets" onChange={(event) => setGoal(event.target.value)} />
            </label>
            <Button type="button" size="sm" variant="outline" disabled={goal.trim().length < 3 || busy !== null} data-testid="train-studio-plan-make" onClick={() => void makePlan()}>
              {busy === "plan" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
              Plan it
            </Button>
          </div>
          {plan ? (
            <div className="space-y-1" data-testid="train-studio-plan-result" data-intent={plan.intent} data-ready={plan.ready}>
              <p className="text-ui-sm text-foreground">{plan.summary}</p>
              <ol className="space-y-1 text-ui-xs text-foreground-subtle">
                {plan.steps.map((step) => (
                  <li key={step.id} data-testid={`train-studio-step-${step.id}`} data-status={step.status}>
                    <span className="font-medium text-foreground">{step.title}</span>{" "}
                    <span>[{step.status === "ready" ? "ready" : step.status === "needs-download" ? "needs a download" : "unsupported on this Mac"}]</span> {step.detail}
                    {step.reason ? <span className="text-destructive"> {step.reason}</span> : null}
                    {step.anchor ? <> <Button type="button" size="sm" variant="ghost" onClick={() => goTo(step.anchor!)}>Go to step</Button></> : null}
                  </li>
                ))}
              </ol>
            </div>
          ) : null}
        </div>

        <div className="grid gap-3 md:grid-cols-2" data-testid="train-studio-workspace">
          {sections.map((section) => section.items.length === 0 ? null : (
            <div key={section.id} className="space-y-1" data-testid={`train-studio-${section.id}`}>
              <div className="text-ui-xs font-medium text-foreground" title={SECTION_HINT[section.id]}>{section.title} ({section.items.length})</div>
              <ul className="space-y-0.5 text-ui-xs text-foreground-subtle">
                {section.items.slice(0, 6).map((item) => (
                  <li key={item.id} data-testid="train-studio-item" data-state={item.state}>
                    <span className="text-foreground">{item.label}</span> · {item.state}{item.detail ? ` · ${item.detail}` : ""}
                    {item.next ? <> <Button type="button" size="sm" variant="ghost" data-testid="train-studio-next" onClick={() => goTo(item.next!.anchor)}>{item.next.label}</Button></> : null}
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>

        {state.adapters.length > 0 ? (
          <div className="space-y-2" data-testid="train-studio-lineage">
            <label className="flex items-center gap-2 text-ui-xs text-foreground-subtle">
              Lineage of
              <Select value={toSelectValue(focus)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setFocus(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Lineage adapter">
<SelectValue />
</SelectTrigger>
<SelectContent>
                <SelectItem value={SELECT_EMPTY_VALUE}>Choose an adapter</SelectItem>
                {state.adapters.map((view) => <SelectItem value={view.record.id} key={view.record.id}>{view.record.name}</SelectItem>)}
              </SelectContent>
</Select>
            </label>
            {lineage ? (
              <div className="space-y-1" data-testid="train-studio-lineage-graph">
                <ul className="space-y-0.5 text-ui-xs text-foreground-subtle">
                  {lineage.graph.nodes.map((node) => (
                    <li key={node.id} data-testid="train-studio-node" data-kind={node.kind} data-node={node.id}>
                      <span className="text-foreground">{node.kind}</span> · {node.label}
                      {Object.entries(node.hashes).map(([name, hash]) => <span key={name}> · {name} {hash.slice(0, 12)}</span>)}
                      {node.detail ? ` · ${node.detail}` : ""}
                      {node.replayable ? <> <Button type="button" size="sm" variant="ghost" disabled={busy !== null || pendingReplay} data-testid="train-studio-replay" onClick={() => void replay(node.id.slice("run:".length))}>Replay</Button></> : null}
                    </li>
                  ))}
                </ul>
                <ul className="space-y-0.5 text-ui-xs text-foreground-subtle" data-testid="train-studio-edges">
                  {lineage.graph.edges.map((edge) => <li key={`${edge.from}>${edge.to}`}>{edge.from} → {edge.to} ({edge.label})</li>)}
                </ul>
                {lineage.replays.map((verdict) => (
                  <p key={verdict.replayJobId} className="text-ui-xs text-foreground" data-testid="train-studio-replay-verdict" data-verdict={verdict.verdict}>
                    Replay of {verdict.originalJobId}: {verdict.verdict}. {verdict.note}
                  </p>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
        <TrainStudioOptimize models={models} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        {state.adapters.length > 0 ? (
          <div className="space-y-2" data-testid="train-studio-licence" data-use={use}>
            <label className="flex flex-wrap items-center gap-2 text-ui-xs text-foreground-subtle">
              I will use derived models for
              <Select value={use} onValueChange={(nextValue) => void changeUse(nextValue as LicenceUse)}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Intended use of derived models">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {LICENCE_USES.map((item) => <SelectItem value={item} key={item}>{USE_LABEL[item]}</SelectItem>)}
              </SelectContent>
</Select>
              <span>(creating or exporting is refused when a parent's licence forbids it)</span>
            </label>
            {focus ? (
              <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-studio-card-make" onClick={() => void makeCard(focus)}>
                {busy === "card" ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}
                Write model card
              </Button>
            ) : <p className="text-ui-xs text-foreground-subtle">Choose an adapter above to write its model card.</p>}
            {focus ? <TrainStudioJudge adapterId={focus} models={models} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} /> : null}
            {focus ? <TrainStudioBenchmark adapterId={focus} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} /> : null}
            {card ? (
              <div className="space-y-1" data-testid="train-studio-card" data-outcome={card.verdict.outcome}>
                <p className="text-ui-xs text-foreground">Saved {card.path}. Licence check: {card.verdict.outcome} — {card.verdict.reason}</p>
                <pre className="max-h-48 overflow-auto rounded border border-border p-2 text-ui-xs text-foreground-subtle">{card.markdown.split("\n").slice(0, 24).join("\n")}</pre>
              </div>
            ) : null}
          </div>
        ) : null}
        <TrainStudioSoup adapters={state.adapters} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <TrainStudioFineTuneApi call={call} />
        <TrainStudioTogether models={models} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <TrainStudioXtok models={models} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <TrainStudioDirection models={models} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <TrainStudioVerifiedData models={models} call={call} />
        <TrainStudioAsyncRl models={models} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <TrainStudioBlindPanel adapters={state.adapters} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <TrainStudioRoute adapters={state.adapters} call={call} disabled={state.jobs.some((job) => job.state === "running" || job.state === "queued")} />
        <div className="space-y-2" data-testid="train-studio-bundle">
          <div className="flex flex-wrap items-center gap-2">
            {focus ? <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-studio-publish-folder" onClick={() => void publish(focus, "folder")}>Publish signed bundle to a folder…</Button> : null}
            {focus ? <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-studio-publish-registry" onClick={() => void publish(focus, "registry")}>Publish to a registry folder…</Button> : null}
            <Button type="button" size="sm" variant="outline" disabled={busy !== null} data-testid="train-studio-import" onClick={() => void importBundle(false)}>Import bundle…</Button>
            {inspection && inspection.ok && !inspection.signerTrusted ? <Button type="button" size="sm" variant="ghost" data-testid="train-studio-import-trust" onClick={() => void importBundle(true, inspection.path)}>Trust this signer and import</Button> : null}
          </div>
          {bundle ? <p className="text-ui-xs text-foreground" data-testid="train-studio-bundle-note" data-ok={bundle.ok}>{bundle.note}</p> : null}
          <TrainBundleRegistry call={call} disabled={busy !== null} />
        </div>
        {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
      </div>
    </SettingsGroupCard>
  );
}
