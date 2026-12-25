/**
 * Input forms for the two checkpoint-edit surgery kinds (specs/context-extension-row2792.md,
 * specs/vocab-edit-row2791.md): context extension with a measured accept/refuse check, and vocabulary edits.
 * Both are build-only: the engine's own check decides, and the verdict is shown in the Jobs card.
 */
import { useState } from "react";
import { FolderOpenIcon } from "lucide-react";
import { CONTEXT_EXTEND_METHODS, QUANTIZE_METHODS, UPCYCLE_ROUTER_INITS, type ContextExtendMethod, type ModelSurgerySpec, type QuantizeMethod, type UpcycleRouterInit } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { ModelSelect, type SurgeryFormProps } from "./TrainSurgeryKinds.js";
import { CONTEXT_METHOD_LABELS, parseNumber, parseTokenList } from "./trainSurgeryModel.js";

export function ContextForm({ models, busy, onRun }: SurgeryFormProps) {
  const platform = useOptionalPlatform();
  const [model, setModel] = useState("");
  const [method, setMethod] = useState<ContextExtendMethod>("yarn");
  const [factor, setFactor] = useState("2");
  const [length, setLength] = useState("3072");
  const [text, setText] = useState("");
  const [needle, setNeedle] = useState("0.5");
  const [ratio, setRatio] = useState("2");
  const [name, setName] = useState("");
  const spec = (): ModelSurgerySpec => ({
    kind: "context",
    model,
    method,
    factor: parseNumber(factor, "Scaling factor"),
    length: parseNumber(length, "Check length"),
    textPath: text.trim(),
    minNeedleAccuracy: parseNumber(needle, "Minimum needle accuracy"),
    maxPerplexityRatio: parseNumber(ratio, "Maximum perplexity ratio"),
  });
  const choose = async () => {
    const path = await platform?.selectFile();
    if (path) setText(path);
  };
  const ready = Boolean(model) && text.trim().startsWith("/") && name.trim() !== "";
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="surgery-context">
      <ModelSelect label="Model to extend" value={model} onChange={setModel} models={models} placeholder="Choose a model" />
      <Select value={method} onValueChange={(value) => setMethod(value as ContextExtendMethod)}>
        <SelectTrigger aria-label="Scaling method" className="w-48"><SelectValue /></SelectTrigger>
        <SelectContent>{CONTEXT_EXTEND_METHODS.map((value) => <SelectItem key={value} value={value}>{CONTEXT_METHOD_LABELS[value]}</SelectItem>)}</SelectContent>
      </Select>
      <Input value={factor} aria-label="Scaling factor" inputMode="decimal" className="w-20" onChange={(event) => setFactor(event.target.value)} />
      <Input value={length} aria-label="Check length in tokens" inputMode="numeric" className="w-28" onChange={(event) => setLength(event.target.value)} />
      <Input value={text} aria-label="Haystack text file" placeholder="/path/to/long-text.txt" className="w-64" onChange={(event) => setText(event.target.value)} />
      {platform ? <Button type="button" size="sm" variant="outline" aria-label="Choose haystack text file" onClick={() => void choose()}><FolderOpenIcon className="size-4" /></Button> : null}
      <Input value={needle} aria-label="Minimum needle accuracy" inputMode="decimal" className="w-24" onChange={(event) => setNeedle(event.target.value)} />
      <Input value={ratio} aria-label="Maximum perplexity ratio" inputMode="decimal" className="w-24" onChange={(event) => setRatio(event.target.value)} />
      <Input value={name} aria-label="Extended model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
      <Button type="button" size="sm" disabled={busy || !ready} data-testid="surgery-context-run" onClick={() => onRun("build", spec, name)}>Extend and check</Button>
    </div>
  );
}

export function VocabForm({ models, busy, onRun }: SurgeryFormProps) {
  const [model, setModel] = useState("");
  const [operation, setOperation] = useState<"extend" | "transplant">("extend");
  const [tokens, setTokens] = useState("");
  const [donor, setDonor] = useState("");
  const [name, setName] = useState("");
  const spec = (): ModelSurgerySpec =>
    operation === "extend"
      ? { kind: "vocab", operation, model, tokens: parseTokenList(tokens) }
      : { kind: "vocab", operation, model, donor };
  const ready = Boolean(model) && name.trim() !== "" && (operation === "extend" ? tokens.trim() !== "" : donor !== "");
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="surgery-vocab">
      <ModelSelect label="Model to edit" value={model} onChange={setModel} models={models} placeholder="Choose a model" />
      <Select value={operation} onValueChange={(value) => setOperation(value as "extend" | "transplant")}>
        <SelectTrigger aria-label="Vocabulary operation" className="w-56"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value="extend">Add tokens</SelectItem>
          <SelectItem value="transplant">Use another model's tokenizer</SelectItem>
        </SelectContent>
      </Select>
      {operation === "extend" ? (
        <Input value={tokens} aria-label="New tokens" placeholder="New tokens, comma-separated" className="w-72" onChange={(event) => setTokens(event.target.value)} />
      ) : (
        <ModelSelect label="Tokenizer donor" value={donor} onChange={setDonor} models={models} placeholder="Tokenizer donor" />
      )}
      <Input value={name} aria-label="Edited model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
      <Button type="button" size="sm" disabled={busy || !ready} data-testid="surgery-vocab-run" onClick={() => onRun("build", spec, name)}>Edit and check</Button>
    </div>
  );
}

/**
 * Row 2804: export a model as GPTQ or AWQ safetensors for other engines. The build reads the written file back, scores held-out
 * loss and KL against the source, and accepts or refuses it before the model is listed; the numbers appear in Jobs.
 */
export function QuantizeForm({ models, busy, onRun }: SurgeryFormProps) {
  const platform = useOptionalPlatform();
  const [model, setModel] = useState("");
  const [method, setMethod] = useState<QuantizeMethod>("gptq");
  const [bits, setBits] = useState<"4" | "8">("8");
  const [group, setGroup] = useState<"32" | "64" | "128">("64");
  const [data, setData] = useState("");
  const [rows, setRows] = useState("32");
  const [name, setName] = useState("");
  const effectiveBits = method === "awq" ? "4" : bits;
  const spec = (): ModelSurgerySpec => ({
    kind: "quantize",
    model,
    method,
    bits: Number(effectiveBits) as 4 | 8,
    groupSize: Number(group) as 32 | 64 | 128,
    calibrationPath: data.trim(),
    calibrationRows: parseNumber(rows, "Calibration rows"),
    maxLength: 128,
  });
  const choose = async () => {
    const path = await platform?.selectFile();
    if (path) setData(path);
  };
  const ready = Boolean(model) && data.trim().startsWith("/") && name.trim() !== "";
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="surgery-quantize">
      <ModelSelect label="Model to export" value={model} onChange={setModel} models={models} placeholder="Choose a model" />
      <Select value={method} onValueChange={(value) => setMethod(value as QuantizeMethod)}>
        <SelectTrigger aria-label="Export format" className="w-36"><SelectValue /></SelectTrigger>
        <SelectContent>{QUANTIZE_METHODS.map((value) => <SelectItem key={value} value={value}>{value.toUpperCase()}</SelectItem>)}</SelectContent>
      </Select>
      <Select value={effectiveBits} onValueChange={(value) => setBits(value as "4" | "8")} disabled={method === "awq"}>
        <SelectTrigger aria-label="Bits" className="w-28"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="4">4-bit</SelectItem><SelectItem value="8">8-bit</SelectItem></SelectContent>
      </Select>
      <Select value={group} onValueChange={(value) => setGroup(value as "32" | "64" | "128")}>
        <SelectTrigger aria-label="Group size" className="w-32"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="32">Group 32</SelectItem><SelectItem value="64">Group 64</SelectItem><SelectItem value="128">Group 128</SelectItem></SelectContent>
      </Select>
      <Input value={data} aria-label="Calibration and held-out text file" placeholder="/path/to/rows.jsonl" className="w-64" onChange={(event) => setData(event.target.value)} />
      {platform ? <Button type="button" size="sm" variant="outline" aria-label="Choose calibration file" onClick={() => void choose()}><FolderOpenIcon className="size-4" /></Button> : null}
      <Input value={rows} aria-label="Calibration rows" inputMode="numeric" className="w-20" onChange={(event) => setRows(event.target.value)} />
      <Input value={name} aria-label="Exported model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
      <Button type="button" size="sm" disabled={busy || !ready} data-testid="surgery-quantize-run" onClick={() => onRun("build", spec, name)}>Export and measure</Button>
    </div>
  );
}

/**
 * Row 2790: turn a dense model into a mixture of experts, train only the routers on the user's rows and compare the held-out
 * loss with the dense parent. Build-only; the three losses appear in Jobs.
 */
export function UpcycleForm({ models, busy, onRun }: SurgeryFormProps) {
  const platform = useOptionalPlatform();
  const [model, setModel] = useState("");
  const [experts, setExperts] = useState("4");
  const [topK, setTopK] = useState("1");
  const [routerInit, setRouterInit] = useState<UpcycleRouterInit>("normal");
  const [data, setData] = useState("");
  const [steps, setSteps] = useState("200");
  const [name, setName] = useState("");
  const spec = (): ModelSurgerySpec => ({
    kind: "upcycle",
    model,
    experts: parseNumber(experts, "Expert count"),
    topK: parseNumber(topK, "Top-K"),
    routerInit,
    dataPath: data.trim(),
    steps: parseNumber(steps, "Router training steps"),
    maxLength: 128,
  });
  const choose = async () => {
    const path = await platform?.selectFile();
    if (path) setData(path);
  };
  const ready = Boolean(model) && data.trim().startsWith("/") && name.trim() !== "";
  return (
    <div className="flex flex-wrap items-end gap-2" data-testid="surgery-upcycle">
      <ModelSelect label="Dense model" value={model} onChange={setModel} models={models} placeholder="Choose a dense model" />
      <Input value={experts} aria-label="Expert count" inputMode="numeric" className="w-20" onChange={(event) => setExperts(event.target.value)} />
      <Input value={topK} aria-label="Experts per token" inputMode="numeric" className="w-20" onChange={(event) => setTopK(event.target.value)} />
      <Select value={routerInit} onValueChange={(value) => setRouterInit(value as UpcycleRouterInit)}>
        <SelectTrigger aria-label="Router initialisation" className="w-40"><SelectValue /></SelectTrigger>
        <SelectContent>{UPCYCLE_ROUTER_INITS.map((value) => <SelectItem key={value} value={value}>{value === "normal" ? "Random (normal)" : value === "zeros" ? "Zeros" : "Dense (expert 0)"}</SelectItem>)}</SelectContent>
      </Select>
      <Input value={data} aria-label="Router training rows" placeholder="/path/to/rows.jsonl" className="w-64" onChange={(event) => setData(event.target.value)} />
      {platform ? <Button type="button" size="sm" variant="outline" aria-label="Choose training rows" onClick={() => void choose()}><FolderOpenIcon className="size-4" /></Button> : null}
      <Input value={steps} aria-label="Router training steps" inputMode="numeric" className="w-24" onChange={(event) => setSteps(event.target.value)} />
      <Input value={name} aria-label="Upcycled model name" placeholder="Output name" className="w-48" onChange={(event) => setName(event.target.value)} />
      <Button type="button" size="sm" disabled={busy || !ready} data-testid="surgery-upcycle-run" onClick={() => onRun("build", spec, name)}>Upcycle and train</Button>
    </div>
  );
}
