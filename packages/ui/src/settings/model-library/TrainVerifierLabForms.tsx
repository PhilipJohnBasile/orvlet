/**
 * Input forms for the three Verifier lab actions (specs/verifier-lab-surface.md). Each form owns only its fields; the card
 * shell sends the request and shows the result.
 */
import { useState } from "react";
import { FolderOpenIcon } from "lucide-react";
import type { OrvletEngineModel, StoredAudit, VerifierLabRequest } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { auditLabel, parseCommand, parseFraction, parseWholeNumber } from "./trainVerifierLabModel.js";

export interface LabFormProps {
  readonly busy: boolean;
  /** Sends the request; the builder throws a readable message when the inputs are invalid. */
  readonly onRun: (request: () => VerifierLabRequest) => void;
}

function PathField({ label, value, onChange, placeholder }: { label: string; value: string; onChange: (path: string) => void; placeholder: string }) {
  const platform = useOptionalPlatform();
  return (
    <>
      <Input value={value} aria-label={label} placeholder={placeholder} className="w-64" onChange={(event) => onChange(event.target.value)} />
      {platform ? <Button type="button" size="sm" variant="outline" aria-label={`Choose ${label.toLowerCase()}`} onClick={() => void platform.selectFile().then((path) => { if (path) onChange(path); })}><FolderOpenIcon className="size-4" /></Button> : null}
    </>
  );
}

export function AuditForm({ busy, onRun }: LabFormProps) {
  const [command, setCommand] = useState("");
  const [gold, setGold] = useState("");
  const [limit, setLimit] = useState("0.1");
  const request = (): VerifierLabRequest => ({ action: "audit", command: parseCommand(command, "verifier"), goldPath: gold.trim(), maxFalsePositiveRate: parseFraction(limit, "The false-positive limit") });
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="verifier-lab-audit">
      <Input value={command} aria-label="Verifier command" placeholder="/usr/bin/python3 /path/verifier.py" className="w-72" onChange={(event) => setCommand(event.target.value)} />
      <PathField label="Gold set" value={gold} onChange={setGold} placeholder="/path/gold.jsonl" />
      <Input value={limit} aria-label="False-positive limit" inputMode="decimal" className="w-24" onChange={(event) => setLimit(event.target.value)} />
      <Button type="button" size="sm" disabled={busy || !command.trim() || !gold.trim().startsWith("/")} data-testid="verifier-lab-audit-run" onClick={() => onRun(request)}>Audit verifier</Button>
    </div>
  );
}

export function CompositeForm({ busy, onRun }: LabFormProps) {
  const [commands, setCommands] = useState<string[]>(["", ""]);
  const [gold, setGold] = useState("");
  const [limit, setLimit] = useState("0.1");
  const request = (): VerifierLabRequest => ({
    action: "composite",
    checks: commands.map((text, index) => ({ name: `check ${index + 1}`, command: parseCommand(text, `check ${index + 1}`) })),
    goldPath: gold.trim(),
    maxFalsePositiveRate: parseFraction(limit, "The false-positive limit"),
  });
  return (
    <div className="space-y-2" data-testid="verifier-lab-composite">
      {commands.map((text, index) => (
        <Input key={index} value={text} aria-label={`Check command ${index + 1}`} placeholder="/usr/bin/python3 /path/check.py" className="w-96" onChange={(event) => setCommands((current) => current.map((item, at) => (at === index ? event.target.value : item)))} />
      ))}
      <div className="flex flex-wrap items-end gap-2">
        <Button type="button" size="sm" variant="outline" disabled={commands.length >= 5} onClick={() => setCommands((current) => [...current, ""])}>Add check</Button>
        <Button type="button" size="sm" variant="outline" disabled={commands.length <= 2} onClick={() => setCommands((current) => current.slice(0, -1))}>Remove check</Button>
        <PathField label="Gold set for composite" value={gold} onChange={setGold} placeholder="/path/gold.jsonl" />
        <Input value={limit} aria-label="Composite false-positive limit" inputMode="decimal" className="w-24" onChange={(event) => setLimit(event.target.value)} />
        <Button type="button" size="sm" disabled={busy || commands.some((text) => !text.trim()) || !gold.trim().startsWith("/")} data-testid="verifier-lab-composite-run" onClick={() => onRun(request)}>Fit composite</Button>
      </div>
    </div>
  );
}

export function BandForm({ busy, onRun, models, audits }: LabFormProps & { models: readonly OrvletEngineModel[]; audits: readonly StoredAudit[] }) {
  const [dataset, setDataset] = useState("");
  const [model, setModel] = useState("");
  const [auditId, setAuditId] = useState("");
  const [attempts, setAttempts] = useState("4");
  const [easyMin, setEasyMin] = useState("0.8");
  const [hardMax, setHardMax] = useState("0.3");
  const request = (): VerifierLabRequest => ({
    action: "band", auditId, datasetPath: dataset.trim(), model,
    k: parseWholeNumber(attempts, "Attempts", 1, 32), easyMin: parseFraction(easyMin, "The easy threshold"), hardMax: parseFraction(hardMax, "The hard threshold"),
  });
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="verifier-lab-band">
      <PathField label="Banding dataset" value={dataset} onChange={setDataset} placeholder="/path/data.jsonl" />
      <Select value={model} onValueChange={setModel}>
        <SelectTrigger aria-label="Banding model" className="w-64"><SelectValue placeholder="Local model" /></SelectTrigger>
        <SelectContent>{models.map((item) => <SelectItem key={item.id} value={item.id}>{item.id}</SelectItem>)}</SelectContent>
      </Select>
      <Select value={auditId} onValueChange={setAuditId}>
        <SelectTrigger aria-label="Audited verifier" className="w-72"><SelectValue placeholder="Audited verifier" /></SelectTrigger>
        <SelectContent>{audits.map((item) => <SelectItem key={item.id} value={item.id}>{auditLabel(item)}</SelectItem>)}</SelectContent>
      </Select>
      <Input value={attempts} aria-label="Attempts per row" inputMode="numeric" className="w-20" onChange={(event) => setAttempts(event.target.value)} />
      <Input value={easyMin} aria-label="Easy at or above" inputMode="decimal" className="w-20" onChange={(event) => setEasyMin(event.target.value)} />
      <Input value={hardMax} aria-label="Hard at or below" inputMode="decimal" className="w-20" onChange={(event) => setHardMax(event.target.value)} />
      <Button type="button" size="sm" disabled={busy || !dataset.trim().startsWith("/") || !model || !auditId} data-testid="verifier-lab-band-run" onClick={() => onRun(request)}>Band dataset</Button>
    </div>
  );
}
