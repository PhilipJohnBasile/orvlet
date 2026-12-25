/**
 * Model surgery -> Search merge (row 2788, specs/merge-search-row2788.md): a seeded evolutionary search over merge
 * weights of two to four local checkpoints, scored on the user's own held-out JSONL within a candidate, time and
 * memory budget. The form starts the build job; the progress list shows each candidate's loss from the job.
 */
import { useState } from "react";
import { FolderOpenIcon } from "lucide-react";
import { MERGE_SEARCH_METHODS, type MergeSearchMethod, type ModelSurgerySpec, type TrainingJob } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import type { SurgeryFormProps } from "./TrainSurgeryKinds.js";
import { parseNumber } from "./trainSurgeryModel.js";

const METHOD_LABELS: Record<MergeSearchMethod, string> = { linear: "Linear weights", slerp: "SLERP (two models)", ties: "TIES (first model is the base)" };

export function SearchForm({ models, busy, onRun }: SurgeryFormProps) {
  const platform = useOptionalPlatform();
  const [picked, setPicked] = useState<string[]>([]);
  const [methods, setMethods] = useState<MergeSearchMethod[]>(["linear"]);
  const [data, setData] = useState("");
  const [seed, setSeed] = useState("0");
  const [candidates, setCandidates] = useState("24");
  const [seconds, setSeconds] = useState("600");
  const [memory, setMemory] = useState("");
  const [name, setName] = useState("");
  const toggle = (id: string) => setPicked((current) => (current.includes(id) ? current.filter((item) => item !== id) : current.length < 4 ? [...current, id] : current));
  const toggleMethod = (method: MergeSearchMethod) => setMethods((current) => (current.includes(method) ? current.filter((item) => item !== method) : [...current, method]));
  const spec = (): ModelSurgerySpec => ({
    kind: "search", models: picked, methods, datasetPath: data.trim(), seed: parseNumber(seed, "Seed"), maxCandidates: parseNumber(candidates, "Maximum candidates"),
    maxSeconds: parseNumber(seconds, "Maximum seconds"), maxLength: 256, ...(memory.trim() ? { maxMemoryMb: parseNumber(memory, "Maximum memory (MB)") } : {}),
  });
  const ready = picked.length >= 2 && methods.length > 0 && data.trim().startsWith("/") && name.trim() !== "";
  const choose = async () => {
    const path = await platform?.selectFile();
    if (path) setData(path);
  };
  return (
    <div className="space-y-2" data-testid="surgery-search">
      <fieldset className="space-y-1">
        <legend className="text-ui-xs text-foreground-subtle">Checkpoints to search over (choose 2 to 4)</legend>
        {models.map((item) => (
          <label key={item.id} className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={picked.includes(item.id)} onChange={() => toggle(item.id)} aria-label={`Search ${item.id}`} />
            <span>{item.id}</span>
          </label>
        ))}
      </fieldset>
      <fieldset className="flex flex-wrap gap-3">
        <legend className="text-ui-xs text-foreground-subtle">Methods the search may choose from</legend>
        {MERGE_SEARCH_METHODS.map((method) => (
          <label key={method} className="flex items-center gap-2 text-ui-sm">
            <input type="checkbox" checked={methods.includes(method)} onChange={() => toggleMethod(method)} aria-label={`Search method ${method}`} />
            <span>{METHOD_LABELS[method]}</span>
          </label>
        ))}
      </fieldset>
      <div className="flex flex-wrap items-end gap-2">
        <Input value={data} aria-label="Held-out dataset" placeholder="/path/to/held-out.jsonl" className="w-64" onChange={(event) => setData(event.target.value)} />
        {platform ? <Button type="button" size="sm" variant="outline" aria-label="Choose held-out file" onClick={() => void choose()}><FolderOpenIcon className="size-4" /></Button> : null}
        <Input value={seed} aria-label="Search seed" inputMode="numeric" className="w-20" onChange={(event) => setSeed(event.target.value)} />
        <Input value={candidates} aria-label="Maximum candidates" inputMode="numeric" className="w-24" onChange={(event) => setCandidates(event.target.value)} />
        <Input value={seconds} aria-label="Maximum seconds" inputMode="numeric" className="w-24" onChange={(event) => setSeconds(event.target.value)} />
        <Input value={memory} aria-label="Maximum memory in MB" inputMode="numeric" placeholder="Memory MB (optional)" className="w-40" onChange={(event) => setMemory(event.target.value)} />
        <Input value={name} aria-label="Searched model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
        <Button type="button" size="sm" disabled={busy || !ready} data-testid="surgery-search-run" onClick={() => onRun("build", spec, name)}>Search merge</Button>
      </div>
    </div>
  );
}

/** The newest merge-search job's candidate list (job detail, one candidate per line) and its current step. */
export function SearchProgress({ jobs }: { jobs: readonly TrainingJob[] }) {
  const job = [...jobs].reverse().find((item) => item.kind === "surgery" && item.detail?.startsWith("#"));
  if (!job?.detail) return null;
  const lines = job.detail.split("\n");
  const rows = lines.filter((line) => line.startsWith("#"));
  const summary = lines.filter((line) => !line.startsWith("#"));
  return (
    <div className="space-y-1 rounded border border-border p-2 text-ui-xs" data-testid="surgery-search-progress">
      <div className="text-foreground">{job.name}: {rows.length} candidates scored{job.step ? `; ${job.step}` : ""}</div>
      <ol className="max-h-40 list-none overflow-y-auto font-mono">{rows.map((row) => <li key={row}>{row}</li>)}</ol>
      {summary.map((line) => <div key={line} className="text-foreground-subtle">{line}</div>)}
    </div>
  );
}
