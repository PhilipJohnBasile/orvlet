// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Train → Distillation (specs/teacher-distillation-v153.md, rows 1552-1554): logit and on-policy
 * distillation from an explicitly selected teacher, and reviewed sequence distillation where the
 * user accepts or rejects every teacher answer before the student trains. Everything goes through
 * Main (`trainAndExport`); Main attests each report, and this card shows what was and was not measured.
 */
import { useState } from "react";
import { Loader2Icon } from "lucide-react";
import {
  ENDPOINT_TEACHER_MAX_TOP_K,
  curriculumTrainingProblem,
  describeDistillationReport,
  distillationObjectiveRequestSchema,
  distillationTrainingSchema,
  generationTermsSchema,
  isTrainingJobActive,
  type DistillationCurriculumView,
  type DistillationExperimentView,
  type TeacherRoute,
  type TrainingRequest,
  type TrainingStateView,
} from "@orvlet/shared/train-and-export";
import type { OrvletEngineModel } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import type { TrainCall } from "./trainCall.js";
import { TeacherEndpointFields, TeacherSourceSelect, type TeacherSource } from "./TrainTeacherEndpointRow1554.js";

type Objective = "logit-full" | "logit-topk" | "on-policy-full" | "on-policy-topk";
const OBJECTIVES: readonly { value: Objective; label: string }[] = [
  { value: "logit-full", label: "Logit KD, full vocabulary" },
  { value: "logit-topk", label: "Logit KD, top-k approximation" },
  { value: "on-policy-full", label: "On-policy KD, full vocabulary" },
  { value: "on-policy-topk", label: "On-policy KD, top-k approximation" },
];

const number = (value: string, fallback: number) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
};
const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

function ModelPicker({ label, value, onChange, models, testId }: { label: string; value: string; onChange: (value: string) => void; models: readonly OrvletEngineModel[]; testId: string }) {
  return (
    <Select value={value} onValueChange={onChange}>
      <SelectTrigger className="w-64" aria-label={label} data-testid={testId}>
        <SelectValue placeholder={label} />
      </SelectTrigger>
      <SelectContent>
        {models.map((model) => (
          <SelectItem key={model.id} value={model.id}>
            {model.name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function useFile() {
  const platform = usePlatform();
  const [path, setPath] = useState<string | null>(null);
  const choose = async () => {
    const chosen = await platform.selectFile();
    if (chosen) setPath(chosen);
  };
  return { path, choose };
}

function ExperimentRow({ view, call, busy }: { view: DistillationExperimentView; call: TrainCall; busy: boolean }) {
  const confirm = useConfirmDialog();
  const [error, setError] = useState<string | null>(null);
  const report = view.report;
  const evaluation = report.evaluation;
  const remove = async () => {
    const accepted = await confirm({
      title: `Delete the distillation run ${report.name}?`,
      description: `This permanently deletes ${view.path}, including its adapter, fused export and copied data.`,
      confirmLabel: "Delete run",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (!accepted) return;
    try {
      await call({ op: "removeDistillation", id: view.id });
    } catch (removeError) {
      setError(errorText(removeError));
    }
  };
  return (
    <div className="space-y-1 border-t border-border px-4 py-3 first:border-t-0" data-testid="distillation-run" data-run-id={view.id}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-ui-sm font-medium text-foreground">{report.name}</span>
            <Badge variant={report.status === "completed" ? "outline" : "destructive"}>{report.status === "completed" ? "Completed" : report.status === "stopped" ? "Stopped" : "Rejected"}</Badge>
            {report.objective ? <Badge variant="outline">{report.objective.label}</Badge> : null}
            {report.status === "completed" ? <Badge variant="outline">{view.attested ? "Artifacts attested" : "Not attested"}</Badge> : null}
          </div>
          <p className="text-ui-xs text-foreground-subtle" data-testid="distillation-summary">
            {describeDistillationReport(report)}
          </p>
          {report.teacher && report.student ? (
            <p className="text-ui-xs text-foreground-subtle">
              Teacher {report.teacher.modelId} ({report.teacher.revisionSHA256.slice(0, 10)}…) → student {report.student.modelId} ({report.student.revisionSHA256.slice(0, 10)}…), tokenizer {report.student.tokenizerSHA256.slice(0, 10)}…
            </p>
          ) : null}
          {evaluation ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="distillation-regressions">
              Reloaded export vs original student: {evaluation.deltaFusedExport.newlyCorrect} newly correct, {evaluation.deltaFusedExport.lostCorrect} regressed; reference loss {evaluation.originalStudent.referenceNLL?.toFixed(3) ?? "not measured"} → {evaluation.reloadedFusedExport.referenceNLL?.toFixed(3) ?? "not measured"}.
            </p>
          ) : null}
          {report.teacherCost ? (
            <p className="text-ui-xs text-foreground-subtle">
              Teacher cost: {report.teacherCost.teacherForwardTokens.toLocaleString()} scored tokens in {report.teacherCost.teacherSeconds.toFixed(1)} s
              {report.teacherCost.curriculumGeneration ? `, plus ${report.teacherCost.curriculumGeneration.teacherGeneratedTokens.toLocaleString()} generated tokens in ${report.teacherCost.curriculumGeneration.teacherSeconds.toFixed(1)} s` : ""} (local compute).
            </p>
          ) : null}
          {report.onPolicy ? (
            <p className="text-ui-xs text-foreground-subtle" data-testid="distillation-on-policy">
              On-policy scores: {report.onPolicy.queue["admitted"] ?? 0} admitted of {report.onPolicy.queue["submitted"] ?? 0} submitted, at most {report.onPolicy.peakInFlight} in flight; {report.onPolicy.chargedTeacherTokens.toLocaleString()} of {report.onPolicy.teacherTokenBudget.toLocaleString()} budget tokens charged.
            </p>
          ) : null}
          {report.data?.curriculum ? (
            <p className="text-ui-xs text-foreground-subtle">
              Reviewed curriculum: {report.data.curriculum.accepted} accepted, {report.data.curriculum.rejected} rejected (review {report.data.curriculum.reviewSHA256.slice(0, 10)}…).
            </p>
          ) : null}
          {report.rejections.map((item) => (
            <p key={item.code} role="alert" className="text-ui-xs text-destructive">
              {item.code}: {item.message}
            </p>
          ))}
          {report.notEstablished.length > 0 ? <p className="text-ui-xs text-foreground-subtle">Not established: {report.notEstablished.join(" ")}</p> : null}
          {!view.attested && view.attestationProblem && report.status === "completed" ? <p className="text-ui-xs text-destructive">{view.attestationProblem}</p> : null}
        </div>
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void remove()}>
          Delete
        </Button>
      </div>
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function CurriculumRow({ view, call, busy, students }: { view: DistillationCurriculumView; call: TrainCall; busy: boolean; students: readonly OrvletEngineModel[] }) {
  const confirm = useConfirmDialog();
  const [open, setOpen] = useState(false);
  const [student, setStudent] = useState("");
  const [name, setName] = useState(`${view.name} student`.slice(0, 80));
  const heldOut = useFile();
  const [error, setError] = useState<string | null>(null);
  const problem = curriculumTrainingProblem(view.curriculum, view.review, view.curriculumSHA256);
  const remove = async () => {
    const accepted = await confirm({
      title: `Delete the curriculum ${view.name}?`,
      description: "This permanently deletes the generated teacher answers and review decisions for this curriculum.",
      confirmLabel: "Delete curriculum",
      cancelLabel: "Cancel",
      confirmVariant: "destructive",
    });
    if (!accepted) return;
    setError(null);
    try {
      await call({ op: "removeDistillationCurriculum", id: view.id });
    } catch (removeError) {
      setError(errorText(removeError));
    }
  };
  const decide = async (decisions: Extract<TrainingRequest, { op: "reviewDistillationCurriculum" }>["decisions"]) => {
    setError(null);
    try {
      await call({ op: "reviewDistillationCurriculum", curriculumId: view.id, curriculumSHA256: view.curriculumSHA256, decisions });
    } catch (reviewError) {
      setError(errorText(reviewError));
    }
  };
  const train = async () => {
    if (!heldOut.path) return;
    setError(null);
    try {
      await call({ op: "startSequenceDistillation", name: name.trim(), curriculumId: view.id, curriculumSHA256: view.curriculumSHA256, studentModel: student, heldOutPath: heldOut.path, training: distillationTrainingSchema.parse({}) });
    } catch (startError) {
      setError(errorText(startError));
    }
  };
  return (
    <div className="space-y-2 border-t border-border px-4 py-3 first:border-t-0" data-testid="distillation-curriculum" data-curriculum-id={view.id}>
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-ui-sm font-medium text-foreground">{view.name}</span>
        <Badge variant="outline">Teacher {view.curriculum.teacher.modelId}</Badge>
        <Badge variant="outline" data-testid="distillation-review-counts">
          {view.counts.accepted} accepted · {view.counts.rejected} rejected · {view.counts.pending} pending
        </Badge>
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(!open)} data-testid="distillation-review-toggle">
          {open ? "Hide answers" : "Review answers"}
        </Button>
        <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="distillation-curriculum-delete" onClick={() => void remove()}>
          Delete
        </Button>
      </div>
      <p className="text-ui-xs text-foreground-subtle">
        Generated at temperature {view.curriculum.generation.temperature}, at most {view.curriculum.generation.maxNewTokens} tokens, seed {view.curriculum.generation.seed}; {view.curriculum.cost.teacherGeneratedTokens.toLocaleString()} teacher tokens in {view.curriculum.cost.teacherSeconds.toFixed(1)} s. Teacher license: {view.curriculum.teacher.license ?? "not declared"}.
      </p>
      {open ? (
        <div className="space-y-1">
          <div className="flex flex-wrap gap-2">
            <Button type="button" size="sm" variant="outline" disabled={busy} data-testid="distillation-accept-all" onClick={() => void decide(view.curriculum.items.map((item) => ({ itemId: item.id, decision: "accepted" as const })))}>
              Accept all {view.curriculum.items.length}
            </Button>
            <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void decide(view.curriculum.items.filter((item) => !item.finished).map((item) => ({ itemId: item.id, decision: "rejected" as const })))}>
              Reject unfinished answers
            </Button>
          </div>
          <ul className="max-h-72 space-y-1 overflow-y-auto">
            {view.curriculum.items.map((item) => {
              const decision = view.review.decisions[item.id] ?? "pending";
              return (
                <li key={item.id} className="flex items-start justify-between gap-2 text-ui-xs" data-testid="distillation-item" data-decision={decision}>
                  <span className="min-w-0 text-foreground-subtle">
                    <span className="text-foreground">{item.prompt}</span> → {item.completion || "(empty)"}
                    {item.finished ? "" : " (cut off)"}
                  </span>
                  <span className="flex shrink-0 gap-1">
                    <Button type="button" size="sm" variant={decision === "accepted" ? "default" : "outline"} disabled={busy} onClick={() => void decide([{ itemId: item.id, decision: "accepted" }])}>
                      Accept
                    </Button>
                    <Button type="button" size="sm" variant={decision === "rejected" ? "default" : "outline"} disabled={busy} onClick={() => void decide([{ itemId: item.id, decision: "rejected" }])}>
                      Reject
                    </Button>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <ModelPicker label="Student model" value={student} onChange={setStudent} models={students.filter((model) => model.id !== view.curriculum.teacher.modelId)} testId="distillation-sequence-student" />
        <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void heldOut.choose()}>
          Held-out tasks (.jsonl)
        </Button>
        <span className="truncate font-mono text-ui-xs text-foreground-subtle">{heldOut.path ?? "No held-out file"}</span>
        <Input aria-label="Run name" value={name} onChange={(event) => setName(event.target.value)} className="w-48" />
        <Button type="button" size="sm" disabled={busy || problem !== null || !student || !heldOut.path || !name.trim()} data-testid="distillation-sequence-start" onClick={() => void train()}>
          Train on accepted answers
        </Button>
      </div>
      {problem ? (
        <p className="text-ui-xs text-foreground-subtle" data-testid="distillation-review-problem">
          {problem}
        </p>
      ) : null}
      {error ? (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

export function TrainDistillationV153({ state, models, call, ready }: { state: TrainingStateView; models: readonly OrvletEngineModel[]; call: TrainCall; ready: boolean }) {
  const chat = models.filter((model) => model.kind === "chat" && (model.format === "mlx" || model.format === "safetensors"));
  const running = state.jobs.some(isTrainingJobActive);
  const [teacher, setTeacher] = useState("");
  const [teacherSource, setTeacherSource] = useState<TeacherSource>("library");
  const [teacherRoute, setTeacherRoute] = useState<TeacherRoute | null>(null);
  const [student, setStudent] = useState("");
  const [objective, setObjective] = useState<Objective>("logit-full");
  const [temperature, setTemperature] = useState("2");
  const [topK, setTopK] = useState("20");
  const [iterations, setIterations] = useState("120");
  const [name, setName] = useState("");
  const train = useFile();
  const heldOut = useFile();
  const [curriculumTeacher, setCurriculumTeacher] = useState("");
  const [curriculumName, setCurriculumName] = useState("");
  const prompts = useFile();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
    } catch (workError) {
      setError(errorText(workError));
    } finally {
      setBusy(false);
    }
  };
  const [kind, payload] = objective.startsWith("on-policy") ? (["on-policy", objective.endsWith("topk") ? "topk" : "full"] as const) : (["logit", objective.endsWith("topk") ? "topk" : "full"] as const);
  const start = () =>
    run(() =>
      call({
        op: "startDistillation",
        name: name.trim(),
        ...(teacherSource === "library" ? { teacherModel: teacher } : teacherRoute ? { teacherRoute } : {}),
        studentModel: student,
        objective: distillationObjectiveRequestSchema.parse({ kind, payload, temperature: number(temperature, 2), ...(payload === "topk" ? { topK: number(topK, 20) } : {}) }),
        trainPath: train.path ?? "",
        heldOutPath: heldOut.path ?? "",
        training: distillationTrainingSchema.parse({ iterations: number(iterations, 120) }),
      }),
    );
  const generate = () => run(() => call({ op: "generateDistillationCurriculum", name: curriculumName.trim(), teacherModel: curriculumTeacher, promptsPath: prompts.path ?? "", generation: generationTermsSchema.parse({}) }));
  const experiments = state.distillations ?? [];
  const curricula = state.distillationCurricula ?? [];
  if (!ready && experiments.length === 0 && curricula.length === 0) return null;
  const teacherChosen = teacherSource === "library" ? Boolean(teacher) && teacher !== student : teacherRoute !== null && objective === "on-policy-topk" && number(topK, 0) <= ENDPOINT_TEACHER_MAX_TOP_K;
  const canStart = ready && !busy && !running && teacherChosen && student && train.path && heldOut.path && name.trim();
  return (
    <div className="space-y-2" data-testid="train-distillation">
      <div className="text-ui-sm font-medium text-foreground">Teacher-to-student distillation</div>
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Distill a larger local model into a smaller one that uses the same tokenizer. Logit distillation trains on the teacher's probabilities (full or labelled top-k);
        on-policy distillation scores the student's own samples; sequence distillation trains only on teacher answers you accepted. Every run reloads the adapter and
        the fused export from disk and compares them with the original student on your held-out tasks.
      </p>
      {ready ? (
        <SettingsGroupCard>
          <div className="space-y-3 px-4 py-3">
            <div className="flex flex-wrap items-center gap-2">
              <TeacherSourceSelect
                value={teacherSource}
                onChange={(value) => {
                  setTeacherSource(value);
                  if (value !== "library") setObjective("on-policy-topk");
                }}
              />
              {teacherSource === "library" ? <ModelPicker label="Teacher model" value={teacher} onChange={setTeacher} models={chat} testId="distillation-teacher" /> : null}
              <ModelPicker label="Student model" value={student} onChange={setStudent} models={chat.filter((model) => teacherSource !== "library" || model.id !== teacher)} testId="distillation-student" />
              <Select value={objective} onValueChange={(value) => setObjective(value as Objective)}>
                <SelectTrigger className="w-64" aria-label="Objective" data-testid="distillation-objective">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {OBJECTIVES.map((item) => (
                    <SelectItem key={item.value} value={item.value}>
                      {item.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
            {teacherSource !== "library" ? <TeacherEndpointFields key={teacherSource} source={teacherSource} call={call} onChange={setTeacherRoute} /> : null}
            <div className="flex flex-wrap items-center gap-2">
              <Input aria-label="Temperature" value={temperature} onChange={(event) => setTemperature(event.target.value)} className="w-20" inputMode="decimal" />
              {payload === "topk" ? <Input aria-label="Top k" value={topK} onChange={(event) => setTopK(event.target.value)} className="w-20" inputMode="numeric" /> : null}
              <Input aria-label="Iterations" value={iterations} onChange={(event) => setIterations(event.target.value)} className="w-24" inputMode="numeric" />
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void train.choose()}>
                Training data (.jsonl)
              </Button>
              <span className="truncate font-mono text-ui-xs text-foreground-subtle">{train.path ?? "None"}</span>
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void heldOut.choose()}>
                Held-out tasks (.jsonl)
              </Button>
              <span className="truncate font-mono text-ui-xs text-foreground-subtle">{heldOut.path ?? "None"}</span>
              <Input aria-label="Run name" placeholder="Run name" value={name} onChange={(event) => setName(event.target.value)} className="w-48" data-testid="distillation-name" />
              <Button type="button" size="sm" disabled={!canStart} data-testid="distillation-start" onClick={() => void start()}>
                {busy ? <Loader2Icon className="size-3.5 animate-spin" aria-hidden /> : null}
                Start distillation
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2 border-t border-border pt-3">
              <span className="text-ui-xs text-foreground-subtle">Reviewed sequence distillation:</span>
              <ModelPicker label="Teacher model" value={curriculumTeacher} onChange={setCurriculumTeacher} models={chat} testId="distillation-curriculum-teacher" />
              <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => void prompts.choose()}>
                Prompts (.jsonl)
              </Button>
              <span className="truncate font-mono text-ui-xs text-foreground-subtle">{prompts.path ?? "None"}</span>
              <Input aria-label="Curriculum name" placeholder="Curriculum name" value={curriculumName} onChange={(event) => setCurriculumName(event.target.value)} className="w-48" />
              <Button type="button" size="sm" disabled={busy || running || !curriculumTeacher || !prompts.path || !curriculumName.trim()} data-testid="distillation-generate" onClick={() => void generate()}>
                Generate teacher answers
              </Button>
            </div>
            {error ? (
              <p role="alert" className="text-ui-sm text-destructive" data-testid="distillation-error">
                {error}
              </p>
            ) : null}
          </div>
        </SettingsGroupCard>
      ) : null}
      {curricula.length > 0 ? (
        <SettingsGroupCard>
          {curricula.map((view) => (
            <CurriculumRow key={view.id} view={view} call={call} busy={running || busy} students={chat} />
          ))}
        </SettingsGroupCard>
      ) : null}
      {experiments.length > 0 ? (
        <SettingsGroupCard>
          {experiments.map((view) => (
            <ExperimentRow key={view.id} view={view} call={call} busy={running} />
          ))}
        </SettingsGroupCard>
      ) : null}
    </div>
  );
}
