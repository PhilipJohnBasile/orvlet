/**
 * Train → Model Studio → Verified data (specs/model-studio-verified-data-row2742.md, row 2742): a local chat model writes
 * several answers per brief, a hard gate (pattern, forbidden pattern, length) drops the bad ones, the best survivor becomes
 * the SFT target, and grounding pairs are mixed in. The result is a train.jsonl for New fine-tune.
 */
import { useCallback, useEffect, useState } from "react";
import { Loader2Icon } from "lucide-react";
import type { OrvletEngineModel, VerifiedDataRecord } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import type { TrainCall } from "./trainCall.js";
import { trainableModels } from "./trainShared.js";
import { SELECT_EMPTY_VALUE, Select, SelectContent, SelectItem, SelectTrigger, SelectValue, fromSelectValue, toSelectValue } from "@/components/ui/select.js";

export function TrainStudioVerifiedData({ models, call }: { models: readonly OrvletEngineModel[]; call: TrainCall }) {
  const platform = usePlatform();
  const choices = trainableModels(models);
  const [model, setModel] = useState("");
  const [briefs, setBriefs] = useState("");
  const [grounding, setGrounding] = useState("");
  const [name, setName] = useState("verified-data");
  const [samples, setSamples] = useState("4");
  const [mustMatch, setMustMatch] = useState("");
  const [forbid, setForbid] = useState("");
  const [records, setRecords] = useState<readonly VerifiedDataRecord[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(async () => { const r = await call({ op: "listVerifiedData" }); setRecords(r.verifiedData ?? []); }, [call]);
  useEffect(() => { void refresh().catch(() => undefined); }, [refresh]);
  const build = async () => {
    setBusy(true);
    setError(null);
    try {
      const r = await call({ op: "buildVerifiedData", model, briefsPath: briefs, ...(grounding ? { groundingPath: grounding } : {}), name, samples: Number(samples), temperature: 0.9, maxTokens: 64, gate: { ...(mustMatch ? { mustMatch } : {}), ...(forbid ? { forbid } : {}) } });
      if (!r.ok) throw new Error(r.error ?? "The build failed.");
      setRecords(r.verifiedData ?? []);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : String(failure));
    } finally {
      setBusy(false);
    }
  };
  const pick = (set: (path: string) => void) => void platform.selectFile().then((path) => { if (path) set(path); });
  const latest = records[0];
  return (
    <div className="space-y-2" data-testid="train-verified-data">
      <div className="text-ui-sm font-medium text-foreground">Verified data</div>
      <p className="text-ui-xs text-foreground-subtle">A local chat model writes several answers per brief. Only answers that pass your gate are kept, the best one becomes the training answer, and optional grounding pairs (a fact with two wrong options) are mixed in. The result is a train.jsonl for New fine-tune. The Engine must be running.</p>
      <div className="flex flex-wrap items-end gap-2">
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Writer model
          <Select value={toSelectValue(model)} onValueChange={(raw) => { const nextValue = fromSelectValue(raw); return setModel(nextValue); }}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Verified data model">
<SelectValue />
</SelectTrigger>
<SelectContent>
            <SelectItem value={SELECT_EMPTY_VALUE}>Choose a model</SelectItem>
            {choices.map((item) => <SelectItem value={item.id} key={item.id}>{item.id}</SelectItem>)}
          </SelectContent>
</Select>
        </label>
        <Button type="button" size="sm" variant="outline" data-testid="train-verified-briefs" onClick={() => pick(setBriefs)}>{briefs ? briefs.split("/").at(-1) : "Choose briefs…"}</Button>
        <Button type="button" size="sm" variant="outline" data-testid="train-verified-grounding" onClick={() => pick(setGrounding)}>{grounding ? grounding.split("/").at(-1) : "Choose grounding facts…"}</Button>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Name<Input value={name} aria-label="Verified data name" className="w-36" onChange={(event) => setName(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Answers per brief<Input value={samples} aria-label="Verified data samples" className="w-16" onChange={(event) => setSamples(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Must match<Input value={mustMatch} aria-label="Gate must match" className="w-40" onChange={(event) => setMustMatch(event.target.value)} /></label>
        <label className="flex flex-col gap-1 text-ui-xs text-foreground-subtle">Must not match<Input value={forbid} aria-label="Gate must not match" className="w-40" onChange={(event) => setForbid(event.target.value)} /></label>
        <Button type="button" size="sm" variant="outline" disabled={busy || !model || !briefs} data-testid="train-verified-start" onClick={() => void build()}>
          {busy ? <Loader2Icon className="animate-spin" aria-hidden="true" /> : null}Build
        </Button>
      </div>
      {latest ? (
        <ul className="space-y-0.5 text-ui-xs text-foreground" data-testid="train-verified-record" data-kept={latest.kept} data-dropped={latest.dropped.length} data-grounding={latest.groundingPairs}>
          <li>{latest.name}: {latest.kept} of {latest.briefs} briefs kept ({latest.passing} of {latest.candidates} answers passed the gate), {latest.groundingPairs} grounding pairs.</li>
          {latest.dropped.slice(0, 5).map((item) => <li key={item.brief}>Dropped “{item.brief}”: {item.reason}.</li>)}
          <li>Training file: {latest.directory}/train.jsonl</li>
        </ul>
      ) : null}
      {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
    </div>
  );
}
