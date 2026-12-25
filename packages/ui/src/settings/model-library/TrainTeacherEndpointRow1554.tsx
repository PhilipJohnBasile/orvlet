// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
/**
 * Train → Distillation → teacher source (row 1554, specs/teacher-distillation-v153.md, "External teacher
 * routes"): a teacher at an OpenAI-compatible endpoint the user runs, on this Mac's loopback or on one of
 * their runner environments. Main verifies the declared revision before anything starts.
 */
import { useEffect, useState } from "react";
import { ENDPOINT_TEACHER_MAX_TOP_K, TEACHER_REUSE_LICENSES, type RunnerTrainingEnvironmentView, type TeacherRoute } from "@orvlet/shared/train-and-export";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { TrainCall } from "./trainCall.js";

const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error));

export type TeacherSource = "library" | "endpoint" | "runner";
const TEACHER_SOURCES: readonly { value: TeacherSource; label: string }[] = [
  { value: "library", label: "Teacher from the Model library" },
  { value: "endpoint", label: "Teacher at an OpenAI-compatible endpoint" },
  { value: "runner", label: "Teacher served on a runner (over SSH)" },
];

/**
 * Row 1554 external teacher (specs/teacher-distillation-v153.md, "External teacher routes"): a server the
 * user runs (for example `llama-server --alias <name>`) that returns id-bearing top-k log-probabilities.
 * The declared revision is the SHA-256 of its weights file; Main verifies it before anything starts.
 */
export function TeacherEndpointFields({ source, call, onChange }: { source: Exclude<TeacherSource, "library">; call: TrainCall; onChange: (route: TeacherRoute | null) => void }) {
  const [baseURL, setBaseURL] = useState("http://127.0.0.1:8080");
  const [environment, setEnvironment] = useState("");
  const [environments, setEnvironments] = useState<readonly RunnerTrainingEnvironmentView[] | null>(null);
  const [port, setPort] = useState("8080");
  const [model, setModel] = useState("");
  const [revision, setRevision] = useState("");
  const [weightsPath, setWeightsPath] = useState("");
  const [license, setLicense] = useState<(typeof TEACHER_REUSE_LICENSES)[number]>("apache-2.0");
  const [loadError, setLoadError] = useState<string | null>(null);
  const load = async () => {
    setLoadError(null);
    try {
      const result = await call({ op: "listRunnerTraining" });
      setEnvironments(result.runnerTraining?.environments ?? []);
    } catch (error) {
      setLoadError(errorText(error));
    }
  };
  useEffect(() => {
    if (source === "runner") void load();
    // Loaded once per source; the runner list does not change while the card is open.
  }, [source]);
  const selected = environments?.find((item) => item.name === environment);
  const digestOK = /^[0-9a-f]{64}$/u.test(revision.trim());
  const modelOK = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/u.test(model.trim());
  const route: TeacherRoute | null =
    !digestOK || !modelOK
      ? null
      : source === "endpoint"
        ? { kind: "endpoint", baseURL: baseURL.trim(), model: model.trim(), revisionSHA256: revision.trim(), license, ...(weightsPath.trim().startsWith("/") ? { weightsPath: weightsPath.trim() } : {}) }
        : selected && Number.isInteger(Number(port)) && weightsPath.trim().startsWith("/")
          ? { kind: "runner", environment: selected.name, expectedIdentity: selected.identity, port: Number(port), model: model.trim(), revisionSHA256: revision.trim(), weightsPath: weightsPath.trim(), license }
          : null;
  const key = JSON.stringify(route);
  useEffect(() => {
    onChange(key === "null" ? null : (JSON.parse(key) as TeacherRoute));
  }, [key, onChange]);
  return (
    <div className="space-y-2 rounded-md border border-border p-2" data-testid="distillation-teacher-endpoint">
      <p className="text-ui-xs text-foreground-subtle">
        The teacher scores each sampled token prefix through <span className="font-mono">/v1/completions</span> with token-id prompts and id-bearing top-k log-probabilities
        (for example <span className="font-mono">llama-server --alias</span>). Answers must report this model name and keep one server fingerprint; their token bytes must match the
        student's tokenizer. Only on-policy top-k distillation (k ≤ {ENDPOINT_TEACHER_MAX_TOP_K}) uses an endpoint teacher.
      </p>
      <div className="flex flex-wrap items-center gap-2">
        {source === "endpoint" ? (
          <Input aria-label="Teacher endpoint URL" value={baseURL} onChange={(event) => setBaseURL(event.target.value)} className="w-64" data-testid="distillation-teacher-url" />
        ) : (
          <>
            <Select value={environment} onValueChange={setEnvironment}>
              <SelectTrigger className="w-64" aria-label="Runner" data-testid="distillation-teacher-runner">
                <SelectValue placeholder={environments?.length === 0 ? "No runner environments" : "Runner"} />
              </SelectTrigger>
              <SelectContent>
                {(environments ?? []).map((item) => (
                  <SelectItem key={item.name} value={item.name}>
                    {item.name} ({item.identity})
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Input aria-label="Teacher port on the runner" value={port} onChange={(event) => setPort(event.target.value)} className="w-24" inputMode="numeric" />
          </>
        )}
        <Input aria-label="Teacher model name" placeholder="Model name the server reports" value={model} onChange={(event) => setModel(event.target.value)} className="w-56" data-testid="distillation-teacher-model-name" />
        <Select value={license} onValueChange={(value) => setLicense(value as (typeof TEACHER_REUSE_LICENSES)[number])}>
          <SelectTrigger className="w-36" aria-label="Teacher license">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {TEACHER_REUSE_LICENSES.map((item) => (
              <SelectItem key={item} value={item}>
                {item}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Input aria-label="Teacher revision SHA-256" placeholder="SHA-256 of the teacher weights file" value={revision} onChange={(event) => setRevision(event.target.value)} className="w-[34rem] font-mono" data-testid="distillation-teacher-revision" />
        <Input
          aria-label="Teacher weights path"
          placeholder={source === "runner" ? "Weights file on the runner (required)" : "Weights file on this Mac (optional, verified)"}
          value={weightsPath}
          onChange={(event) => setWeightsPath(event.target.value)}
          className="w-80 font-mono"
          data-testid="distillation-teacher-weights"
        />
      </div>
      {selected ? <p className="text-ui-xs text-foreground-subtle">Runner identity: <span className="font-mono">{selected.identity}</span></p> : null}
      {loadError ? <p role="alert" className="text-ui-xs text-destructive">{loadError}</p> : null}
    </div>
  );
}

/** Where the teacher comes from: the Model library (default), an endpoint, or a runner. */
export function TeacherSourceSelect({ value, onChange }: { value: TeacherSource; onChange: (value: TeacherSource) => void }) {
  return (
    <Select value={value} onValueChange={(next) => onChange(next as TeacherSource)}>
      <SelectTrigger className="w-72" aria-label="Teacher source" data-testid="distillation-teacher-source">
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {TEACHER_SOURCES.map((item) => (
          <SelectItem key={item.value} value={item.value}>
            {item.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
