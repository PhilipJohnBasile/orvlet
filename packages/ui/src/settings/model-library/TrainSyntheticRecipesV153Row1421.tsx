import { useEffect, useMemo, useState } from "react";
import type { OrvletEngineModel, TrainingRequest, TrainingResult } from "@orvlet/shared";
import {
  SYNTHETIC_VERIFIER_IDS,
  SYNTHETIC_VERIFIER_LABELS,
  syntheticSampleAdmitted,
  syntheticTrainingRecipeDraftSchema,
  type SyntheticSampleVerification,
  type SyntheticTrainingRecipe,
  type SyntheticTrainingRecipeDraft,
  type SyntheticTrainingRecipeExport,
  type SyntheticTrainingRun,
  type SyntheticTrainingRunSummary,
} from "@orvlet/shared/train-and-export";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Textarea } from "@/components/ui/textarea.js";

type Call = (request: TrainingRequest) => Promise<TrainingResult>;
type Mapping = SyntheticTrainingRecipeDraft["outputMapping"];
const DEFAULT_DRAFT: SyntheticTrainingRecipeDraft = {
  title: "",
  systemPrompt: "Write one original training example at the requested difficulty. Return only the answer.",
  promptTemplate: "Create a {{difficulty}} practice example about {{seed}}. This is sample {{sampleIndex}}.",
  difficulty: "easy",
  outputMapping: { format: "completions", promptField: "prompt", responseField: "completion" },
  temperature: 0.7,
  maxOutputTokens: 256,
};

function mappingFor(format: Mapping["format"]): Mapping {
  if (format === "text") return { format, responseField: "text" };
  if (format === "chat") return { format, promptField: "messages.user.content", responseField: "messages.assistant.content" };
  return { format, promptField: "prompt", responseField: "completion" };
}

function localChatModels(models: readonly OrvletEngineModel[]) {
  return models.filter((model) => model.kind === "chat" && (model.format === "mlx" || model.format === "gguf"));
}

export function TrainSyntheticRecipesV153Row1421({
  models,
  call,
  disabled,
  onAccepted,
}: {
  models: readonly OrvletEngineModel[];
  call: Call;
  disabled: boolean;
  onAccepted: (value: SyntheticTrainingRecipeExport) => void;
}) {
  const candidates = useMemo(() => localChatModels(models), [models]);
  const [recipes, setRecipes] = useState<readonly SyntheticTrainingRecipe[]>([]);
  const [recipeDigests, setRecipeDigests] = useState<Record<string, string>>({});
  const [runs, setRuns] = useState<readonly SyntheticTrainingRunSummary[]>([]);
  const [recipeId, setRecipeId] = useState("");
  const [draft, setDraft] = useState<SyntheticTrainingRecipeDraft>(DEFAULT_DRAFT);
  const [selectedModel, setSelectedModel] = useState("");
  const [seed, setSeed] = useState("");
  const [sampleCount, setSampleCount] = useState(3);
  const [selectedRun, setSelectedRun] = useState<SyntheticTrainingRun>();
  const [requestId, setRequestId] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [cancelling, setCancelling] = useState(false);
  const [verifyRequestId, setVerifyRequestId] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const savedRecipe = recipes.find((recipe) => recipe.id === recipeId);
  const baseDraft = savedRecipe ? savedRecipeDraft(savedRecipe) : DEFAULT_DRAFT;
  const dirty = JSON.stringify(baseDraft) !== JSON.stringify(draft);
  const parsedDraft = syntheticTrainingRecipeDraftSchema.safeParse(draft);

  const refresh = async () => {
    const result = await call({ op: "listSyntheticRecipes" });
    const list = result.syntheticRecipes;
    if (!list) throw new Error("Main returned no saved synthetic recipes.");
    setRecipes(list.recipes);
    setRecipeDigests(list.recipeDigests);
    setRuns(list.runs);
    setSelectedRun((current) => current ? list.runs.some((run) => run.id === current.id) ? current : undefined : undefined);
  };

  useEffect(() => {
    let disposed = false;
    void call({ op: "listSyntheticRecipes" })
      .then((result) => {
        if (disposed) return;
        const list = result.syntheticRecipes;
        if (!list) throw new Error("Main returned no saved synthetic recipes.");
        setRecipes(list.recipes);
        setRecipeDigests(list.recipeDigests);
        setRuns(list.runs);
      })
      .catch((loadError: unknown) => {
        if (!disposed) setError(loadError instanceof Error ? loadError.message : String(loadError));
      });
    return () => { disposed = true; };
  }, [call]);

  const run = async (label: string, work: () => Promise<void>) => {
    setBusy(label);
    setError(undefined);
    setNotice(undefined);
    try {
      await work();
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setBusy(undefined);
    }
  };

  const save = () => run("save", async () => {
    const result = await call({ op: "saveSyntheticRecipe", ...(recipeId ? { id: recipeId, expectedSHA256: recipeDigests[recipeId] } : {}), recipe: draft });
    const saved = result.syntheticRecipe;
    if (!saved) throw new Error("Main returned no saved recipe.");
    setRecipeId(saved.recipe.id);
    setDraft(savedRecipeDraft(saved.recipe));
    await refresh();
    setNotice("Recipe saved on this Mac.");
  });

  const selectRecipe = (nextId: string) => {
    const recipe = recipes.find((item) => item.id === nextId);
    if (!recipe) return;
    setRecipeId(nextId);
    setDraft(savedRecipeDraft(recipe));
    setSelectedRun(undefined);
    setError(undefined);
  };

  const generate = () => run("generate", async () => {
    if (!recipeId || !recipeDigests[recipeId] || !selectedModel) throw new Error("Save the recipe and choose one installed local model before generating.");
    const freshRequestId = globalThis.crypto.randomUUID();
    setRequestId(freshRequestId);
    try {
      const result = await call({
        op: "generateSyntheticSamples",
        requestId: freshRequestId,
        recipeId,
        recipeSHA256: recipeDigests[recipeId],
        modelId: selectedModel,
        seed,
        sampleCount,
      });
      const generated = result.syntheticRun;
      if (!generated) throw new Error("Main returned no generation run.");
      setSelectedRun(generated);
      if (result.syntheticMessage) setNotice(result.syntheticMessage);
      await refresh();
    } finally {
      setRequestId(undefined);
    }
  });

  const cancel = async () => {
    if (!requestId || cancelling) return;
    setCancelling(true);
    setError(undefined);
    try {
      const result = await call({ op: "cancelSyntheticGeneration", requestId });
      setNotice(result.syntheticMessage ?? "Cancellation requested. The active sample will finish or stop before another sample starts.");
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setCancelling(false);
    }
  };

  const loadRun = (runId: string) => run("load", async () => {
    const result = await call({ op: "loadSyntheticRecipeRun", runId });
    if (!result.syntheticRun) throw new Error("Main returned no saved sample run.");
    setSelectedRun(result.syntheticRun);
  });

  const cancelVerification = async () => {
    if (!verifyRequestId || cancelling) return;
    setCancelling(true);
    setError(undefined);
    try {
      await call({ op: "cancelSyntheticVerification", requestId: verifyRequestId });
    } catch (actionError) {
      setError(actionError instanceof Error ? actionError.message : String(actionError));
    } finally {
      setCancelling(false);
    }
  };

  const verifySamples = () => run("verify", async () => {
    if (!selectedRun) return;
    const requestId = globalThis.crypto.randomUUID();
    setVerifyRequestId(requestId);
    let result: Awaited<ReturnType<Call>>;
    try {
      result = await call({ op: "verifySyntheticSamples", runId: selectedRun.id, requestId });
    } finally {
      setVerifyRequestId(undefined);
    }
    if (!result.syntheticRun) throw new Error("Main returned no verified sample run.");
    setSelectedRun(result.syntheticRun);
    if (result.syntheticMessage) {
      setNotice(result.syntheticMessage);
      return;
    }
    const latest = result.syntheticRun.samples.map((sample) => sample.verifications?.at(-1)?.outcome);
    setNotice(`Verifier finished: ${latest.filter((outcome) => outcome === "passed").length} passed, ${latest.filter((outcome) => outcome === "failed").length} failed, ${latest.filter((outcome) => outcome === "unjudged").length} unjudged. Failed and unjudged samples are kept but never exported.`);
  });

  const reviewSample = (sampleId: string, review: "accepted" | "rejected") => run("review", async () => {
    if (!selectedRun) return;
    const result = await call({ op: "reviewSyntheticSample", runId: selectedRun.id, sampleId, review });
    if (!result.syntheticRun) throw new Error("Main returned no reviewed sample run.");
    setSelectedRun(result.syntheticRun);
    await refresh();
  });

  const handoff = () => run("export", async () => {
    if (!selectedRun) return;
    const result = await call({ op: "exportSyntheticAcceptedSamples", runId: selectedRun.id });
    if (!result.syntheticExport) throw new Error("Main returned no accepted dataset export.");
    onAccepted(result.syntheticExport);
    setNotice(`${result.syntheticExport.acceptedCount} accepted samples selected for training. Review the dataset and Start the job when ready.`);
  });

  const lock = disabled || busy !== undefined;
  return (
    <section className="space-y-3 rounded border border-border p-3" data-testid="synthetic-training-recipes">
      <div className="text-ui-sm font-medium">Synthetic training data</div>
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Save a prompt recipe, choose a local model, generate up to 10 samples, review their provenance and select only accepted samples for training. Generation starts the Orvlet Engine only after you press Generate; no provider model is selected for you.
      </p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex min-w-56 flex-col gap-1 text-ui-xs text-foreground-subtle">
          Saved recipe
          <Select value={recipeId || "__new__"} disabled={lock || dirty} onValueChange={(value) => value === "__new__" ? resetDraft(setRecipeId, setDraft, setSelectedRun) : selectRecipe(value)}>
            <SelectTrigger aria-label="Saved synthetic recipe" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__new__">New recipe</SelectItem>
              {recipes.map((recipe) => <SelectItem key={recipe.id} value={recipe.id}>{recipe.title}</SelectItem>)}
            </SelectContent>
          </Select>
        </label>
        {dirty ? <Button size="sm" variant="outline" disabled={lock} onClick={() => { setDraft(baseDraft); setNotice("Unsaved edits discarded."); }}>Discard edits</Button> : null}
        <Button size="sm" variant="outline" disabled={lock || !dirty || !parsedDraft.success} onClick={() => void save()}>{recipeId ? "Save changes" : "Save recipe"}</Button>
      </div>
      <div className="grid gap-3 md:grid-cols-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Recipe name
          <Input aria-label="Synthetic recipe name" maxLength={120} value={draft.title} disabled={lock} onChange={(event) => setDraft({ ...draft, title: event.target.value })} />
        </label>
        <Choice label="Difficulty" value={draft.difficulty} values={["easy", "medium", "hard"]} disabled={lock} onChange={(value) => setDraft({ ...draft, difficulty: value as SyntheticTrainingRecipeDraft["difficulty"] })} />
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">System prompt
          <Textarea aria-label="Synthetic system prompt" maxLength={4_096} value={draft.systemPrompt} disabled={lock} onChange={(event) => setDraft({ ...draft, systemPrompt: event.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Prompt template
          <Textarea aria-label="Synthetic prompt template" maxLength={4_096} value={draft.promptTemplate} disabled={lock} onChange={(event) => setDraft({ ...draft, promptTemplate: event.target.value })} />
          <span className="text-ui-xs text-foreground-subtlest">Use only <code>{"{{seed}}"}</code>, <code>{"{{difficulty}}"}</code> and <code>{"{{sampleIndex}}"}</code> (plus <code>{"{{broken}}"}</code> in repair mode). Values are inserted literally.</span>
        </label>
        <Choice label="Output mapping" value={draft.outputMapping.format} values={["completions", "chat", "text"]} disabled={lock} onChange={(value) => setDraft({ ...draft, outputMapping: mappingFor(value as Mapping["format"]) })} />
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Temperature
          <Input aria-label="Synthetic temperature" type="number" min="0" max="2" step="0.1" value={draft.temperature} disabled={lock} onChange={(event) => setDraft({ ...draft, temperature: Number(event.target.value) })} />
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Maximum output tokens per sample
          <Input aria-label="Maximum output tokens per sample" type="number" min="1" max="1024" step="1" value={draft.maxOutputTokens} disabled={lock} onChange={(event) => setDraft({ ...draft, maxOutputTokens: Number(event.target.value) })} />
        </label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Domain verifier
          <Select value={draft.verifier?.id ?? "__none__"} disabled={lock} onValueChange={(value) => setDraft(withVerifier(draft, value))}>
            <SelectTrigger aria-label="Domain verifier" className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="__none__">None — export every accepted sample</SelectItem>
              {SYNTHETIC_VERIFIER_IDS.map((id) => <SelectItem key={id} value={id}>{SYNTHETIC_VERIFIER_LABELS[id]}</SelectItem>)}
            </SelectContent>
          </Select>
          <span className="text-ui-xs text-foreground-subtlest">With a verifier, only accepted samples that pass it are exported. Missing toolchains, timeouts and malformed verifier output stay unjudged. Nothing is installed. Execution verifiers run the sample only inside the read-only, network-off command sandbox, and only when you press Run verifier.</span>
        </label>
        {draft.verifier ? <label className="flex items-center gap-2 self-end text-ui-xs text-foreground-subtle">
          <Checkbox aria-label="Require constrained decoding" checked={draft.verifier.requireConstrainedDecode} disabled={lock} onCheckedChange={(checked) => setDraft({ ...draft, verifier: { ...draft.verifier!, requireConstrainedDecode: checked === true } })} />
          Require constrained decoding (samples generated without it stay unjudged)
        </label> : null}
        {draft.verifier && SYNTHETIC_VERIFIER_IDS.includes(draft.verifier.id) && draft.verifier.id.endsWith("-execute") ? <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle md:col-span-2">Repair mode: broken input (optional)
          <Textarea aria-label="Repair broken input" maxLength={4_096} value={draft.repair?.brokenInput ?? ""} disabled={lock} onChange={(event) => setDraft(withRepair(draft, event.target.value))} />
          <span className="text-ui-xs text-foreground-subtlest">When set, put <code>{"{{broken}}"}</code> in the prompt template. Samples count as verified repairs only if this input fails the execution verifier and the repaired output passes it. Otherwise nothing is labelled a repair.</span>
        </label> : null}
      </div>
      {!parsedDraft.success ? <p className="text-ui-xs text-destructive">{parsedDraft.error.issues[0]?.message ?? "Check the recipe fields."}</p> : null}

      <div className="grid gap-3 md:grid-cols-2">
        <Choice label="Generation model — selected explicitly" value={selectedModel ? `model:${selectedModel}` : "__none__"} values={["__none__", ...candidates.map((model) => `model:${model.id}`)]} disabled={lock || candidates.length === 0} onChange={(value) => setSelectedModel(value.startsWith("model:") ? value.slice(6) : "")} />
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Seed text
          <Textarea aria-label="Synthetic seed text" maxLength={2_048} value={seed} disabled={lock} onChange={(event) => setSeed(event.target.value)} placeholder="A topic, question or source text to use in the prompt" />
        </label>
        <Choice label="Samples to generate" value={String(sampleCount)} values={["1", "2", "3", "5", "10"]} disabled={lock} onChange={(value) => setSampleCount(Number(value))} />
        {candidates.length === 0 ? <p className="self-end text-ui-xs text-foreground-subtle">Download a local chat model in Browse before generating.</p> : null}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={lock || !savedRecipe || !selectedModel || !seed.trim() || !parsedDraft.success} onClick={() => void generate()}>
          {busy === "generate" ? "Generating…" : "Generate samples"}
        </Button>
        {requestId ? <Button size="sm" variant="outline" disabled={busy !== "generate" || cancelling} onClick={() => void cancel()}>{cancelling ? "Cancelling…" : "Cancel generation"}</Button> : null}
        {busy === "generate" ? <span className="text-ui-xs text-foreground-subtle">Sending up to {sampleCount} sequential requests to {selectedModel}.</span> : null}
      </div>

      {runs.length > 0 ? <div className="flex flex-wrap items-end gap-2">
        <Choice label="Saved generation run" value={selectedRun?.id ? `run:${selectedRun.id}` : "__none__"} values={["__none__", ...runs.map((run) => `run:${run.id}`)]} disabled={lock} onChange={(value) => { if (value.startsWith("run:")) void loadRun(value.slice(4)); else setSelectedRun(undefined); }} />
        {selectedRun ? <Badge variant="outline">{selectedRun.status}</Badge> : null}
      </div> : null}

      {selectedRun ? <div className="space-y-3" data-testid="synthetic-run-review">
        <div className="space-y-1 rounded bg-muted p-2 text-ui-xs text-foreground-subtle">
          <p>Recipe: {selectedRun.recipe.title} · {selectedRun.recipe.difficulty} · {selectedRun.recipe.outputMapping.format} · ID <span className="font-mono">{selectedRun.recipeId}</span></p>
          <p>Run ID: <span className="break-all font-mono">{selectedRun.id}</span></p>
          <p>Selected model: <span className="break-all font-mono">{selectedRun.modelId}</span></p>
          <p>Seed: {selectedRun.seed}</p>
          <p>Sampling: {selectedRun.sampleCount} requested samples · {selectedRun.maxOutputTokens} maximum output tokens per sample · temperature {selectedRun.recipe.temperature}</p>
          <p>Saved recipe digest: <span className="break-all font-mono">{selectedRun.recipeSHA256}</span></p>
          <p>{selectedRun.samples.length} of {selectedRun.sampleCount} requested samples · {selectedRun.samples.filter((sample) => sample.review === "accepted").length} accepted{selectedRun.recipe.verifier ? ` · ${selectedRun.samples.filter((sample) => admittedInRun(selectedRun, sample)).length} accepted and verified` : ""}</p>
          {selectedRun.recipe.verifier ? <p>Verifier: {SYNTHETIC_VERIFIER_LABELS[selectedRun.recipe.verifier.id]}{selectedRun.recipe.verifier.requireConstrainedDecode ? " · constrained decoding required" : ""}</p> : null}
        </div>
        {selectedRun.recipe.verifier ? <div className="flex flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" disabled={lock || selectedRun.status === "running" || selectedRun.samples.length === 0} onClick={() => void verifySamples()}>{busy === "verify" ? "Verifying…" : "Run verifier"}</Button>
          {verifyRequestId ? <Button size="sm" variant="outline" disabled={cancelling} onClick={() => void cancelVerification()}>{cancelling ? "Cancelling…" : "Cancel verification"}</Button> : null}
          <span className="text-ui-xs text-foreground-subtle">Runs known-good and known-bad controls, then compiles each sample locally without executing it.</span>
        </div> : null}
        {selectedRun.samples.map((sample) => <article key={sample.id} className="space-y-2 rounded border border-border p-3" data-testid={`synthetic-sample-${sample.sampleIndex}`}>
          <div className="flex flex-wrap items-center gap-2"><span className="text-ui-sm font-medium">Sample {sample.sampleIndex}</span><Badge variant={sample.review === "accepted" ? "secondary" : sample.review === "rejected" ? "destructive" : "outline"}>{sample.review}</Badge><span className="text-ui-xs text-foreground-subtle">Generated {new Date(sample.generatedAt).toLocaleString("en-US")}</span></div>
          <div><div className="text-ui-xs font-medium">Rendered prompt</div><pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-ui-xs">{sample.prompt}</pre></div>
          <div><div className="text-ui-xs font-medium">Model response</div><pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono text-ui-xs">{sample.response}</pre></div>
          <p className="break-all font-mono text-ui-xs text-foreground-subtle">Response SHA-256: {sample.responseSHA256}</p>
          {selectedRun.recipe.verifier ? <VerificationSummary records={sample.verifications ?? []} /> : null}
          <div className="flex gap-2">
            <Button size="sm" variant={sample.review === "accepted" ? "secondary" : "outline"} disabled={lock || selectedRun.status === "running"} onClick={() => void reviewSample(sample.id, "accepted")}>Accept</Button>
            <Button size="sm" variant={sample.review === "rejected" ? "secondary" : "outline"} disabled={lock || selectedRun.status === "running"} onClick={() => void reviewSample(sample.id, "rejected")}>Reject</Button>
          </div>
        </article>)}
        <Button size="sm" disabled={lock || selectedRun.status === "running" || !selectedRun.samples.some((sample) => selectedRun.recipe.verifier ? admittedInRun(selectedRun, sample) : sample.review === "accepted")} onClick={() => void handoff()}>
          {selectedRun.recipe.verifier ? "Use accepted, verified samples in fine-tune form" : "Use accepted samples in fine-tune form"}
        </Button>
      </div> : null}
      {notice ? <p role="status" className="text-ui-xs text-success">{notice}</p> : null}
      {error ? <p role="alert" className="text-ui-xs text-destructive">{error}</p> : null}
    </section>
  );
}

const UNJUDGED_REASONS: Record<NonNullable<SyntheticSampleVerification["reason"]>, string> = {
  "toolchain-missing": "toolchain missing",
  timeout: "timed out",
  "malformed-output": "malformed verifier output",
  "controls-failed": "controls failed",
  "constrained-decode-absent": "constrained decoding absent",
  "ambiguous-sample": "ambiguous sample",
  cancelled: "cancelled before a verdict",
  "sandbox-unavailable": "sandbox unavailable, code not run",
};

function VerificationSummary({ records }: { records: readonly SyntheticSampleVerification[] }) {
  const latest = records.at(-1);
  if (!latest) return <p className="text-ui-xs text-foreground-subtle" data-testid="synthetic-verification">Verifier: not run · unjudged, not admitted to training data</p>;
  return <div className="space-y-1 text-ui-xs text-foreground-subtle" data-testid="synthetic-verification">
    <div className="flex flex-wrap items-center gap-2">
      <span>Verifier:</span>
      <Badge variant={latest.outcome === "passed" ? "secondary" : latest.outcome === "failed" ? "destructive" : "outline"}>{latest.outcome}{latest.reason ? ` — ${UNJUDGED_REASONS[latest.reason]}` : ""}</Badge>
      {latest.toolchain ? <span className="break-all font-mono">{latest.toolchain.version ?? latest.toolchain.command} · {latest.toolchain.realPath}</span> : null}
      {records.length > 1 ? <span>{records.length} verification records kept</span> : null}
    </div>
    {latest.execution ? <p>Ran in {latest.execution.enforcement} sandbox · {latest.execution.mode} · network {latest.execution.network} · exit {latest.execution.exitCode === null ? `signal ${latest.execution.signal ?? "?"}` : latest.execution.exitCode}</p> : null}
    {latest.repair ? <p data-testid="synthetic-repair-proof">Repair proof: broken input {latest.repair.broken.outcome}{latest.repair.broken.reason ? ` — ${UNJUDGED_REASONS[latest.repair.broken.reason]}` : ""} · {latest.repair.syntaxComparison.verifierId} on the same input {latest.repair.syntaxComparison.outcome}{latest.outcome === "passed" && latest.repair.broken.outcome === "failed" ? " · verified repair" : " · not a verified repair"}</p> : null}
    {latest.controls ? <p>Controls: known-good {latest.controls.positive} · known-bad {latest.controls.negative}</p> : null}
    {latest.diagnostic ? <pre className="max-h-24 overflow-auto whitespace-pre-wrap break-words rounded bg-muted p-2 font-mono">{latest.diagnostic}</pre> : null}
  </div>;
}

/** Mirrors the store's admission rule; the store recomputes it with the broken-input digest at export. */
function admittedInRun(run: SyntheticTrainingRun, sample: SyntheticTrainingRun["samples"][number]): boolean {
  if (!syntheticSampleAdmitted(sample)) return false;
  return !run.recipe.repair || sample.verifications?.at(-1)?.repair?.broken.outcome === "failed";
}

function withRepair(draft: SyntheticTrainingRecipeDraft, brokenInput: string): SyntheticTrainingRecipeDraft {
  const { repair: _repair, ...rest } = draft;
  return brokenInput ? { ...rest, repair: { brokenInput } } : rest;
}

function withVerifier(draft: SyntheticTrainingRecipeDraft, value: string): SyntheticTrainingRecipeDraft {
  const { verifier: _verifier, ...rest } = draft;
  const id = SYNTHETIC_VERIFIER_IDS.find((item) => item === value);
  return id ? { ...rest, verifier: { id, requireConstrainedDecode: draft.verifier?.requireConstrainedDecode ?? false } } : rest;
}

function savedRecipeDraft(recipe: SyntheticTrainingRecipe): SyntheticTrainingRecipeDraft {
  const { id: _id, createdAt: _createdAt, updatedAt: _updatedAt, ...draft } = recipe;
  return draft;
}

function resetDraft(
  setId: (value: string) => void,
  setDraft: (value: SyntheticTrainingRecipeDraft) => void,
  setRun: (value: SyntheticTrainingRun | undefined) => void,
) {
  setId("");
  setDraft(DEFAULT_DRAFT);
  setRun(undefined);
}

function Choice({ label, value, values, disabled, onChange }: { label: string; value: string; values: string[]; disabled: boolean; onChange: (value: string) => void }) {
  return <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">{label}<Select value={value} disabled={disabled} onValueChange={onChange}><SelectTrigger aria-label={label} className="w-full"><SelectValue /></SelectTrigger><SelectContent>{values.map((item) => <SelectItem key={item} value={item}>{item === "__none__" ? "Choose one" : item.startsWith("model:") ? item.slice(6) : item.startsWith("run:") ? item.slice(4) : item}</SelectItem>)}</SelectContent></Select></label>;
}
