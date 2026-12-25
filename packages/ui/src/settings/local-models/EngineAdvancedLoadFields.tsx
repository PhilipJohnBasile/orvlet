import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { advancedFieldLabels, type EngineAdvancedLoadDraft, type KeyValueDraft } from "./engineAdvancedLoadModel.js";

const DEFAULT = "default";

function Choice({ label, value, values, disabled, onChange }: {
  label: string;
  value?: string | number;
  values: ReadonlyArray<{ value: string | number; label: string }>;
  disabled?: boolean;
  onChange: (value: string | undefined) => void;
}) {
  return (
    <label className="flex flex-col gap-1">
      {label}
      <Select value={value === undefined ? DEFAULT : String(value)} disabled={disabled} onValueChange={(value) => onChange(value === DEFAULT ? undefined : value)}>
        <SelectTrigger aria-label={label} className="w-36"><SelectValue /></SelectTrigger>
        <SelectContent>
          <SelectItem value={DEFAULT}>Default</SelectItem>
          {values.map((option) => <SelectItem key={option.value} value={String(option.value)}>{option.label}</SelectItem>)}
        </SelectContent>
      </Select>
    </label>
  );
}

const bits = [16, 8, 4, 3].map((value) => ({ value, label: `${value} bits` }));
const kvGroupSizes = [32, 64, 128].map((value) => ({ value, label: String(value) }));

export function EngineAsymmetricKVFields({ draft, onChange, allowTurbo = true, quantizedKv }: {
  draft: KeyValueDraft;
  onChange: (patch: KeyValueDraft) => void;
  allowTurbo?: boolean;
  quantizedKv?: boolean;
}) {
  const turbo = allowTurbo && draft.kvValueMode === "turbo-quant";
  const hasAsymmetricQuantized =
    (draft.kvKeyBits !== undefined && draft.kvKeyBits < 16) ||
    (draft.kvValueBits !== undefined && draft.kvValueBits < 16) ||
    draft.kvValueMode === "turbo-quant";
  const groupEligible = quantizedKv || hasAsymmetricQuantized;
  return (
    <>
      <Choice label="KV key bits" value={draft.kvKeyBits} values={bits.slice(0, 3)}
        onChange={(value) => onChange({ kvKeyBits: value === undefined ? undefined : Number(value) as KeyValueDraft["kvKeyBits"] })} />
      <Choice label="KV value mode" value={draft.kvValueMode}
        values={[{ value: "affine", label: "Affine" }, ...(allowTurbo ? [{ value: "turbo-quant", label: "TurboQuant (MLX)" }] : [])]}
        onChange={(value) => onChange({ kvValueMode: value as KeyValueDraft["kvValueMode"], kvValueBits: undefined })} />
      <Choice label="KV value bits" value={draft.kvValueBits} values={turbo ? bits.slice(2) : bits.slice(0, 3)}
        onChange={(value) => onChange({ kvValueBits: value === undefined ? undefined : Number(value) as KeyValueDraft["kvValueBits"] })} />
      {allowTurbo ? (
        <Choice
          label="KV group size"
          value={groupEligible ? draft.kvGroupSize : undefined}
          values={kvGroupSizes}
          disabled={!groupEligible}
          onChange={(value) =>
            onChange({
              kvGroupSize:
                value === undefined ? undefined : (Number(value) as KeyValueDraft["kvGroupSize"]),
            })
          }
        />
      ) : null}
    </>
  );
}

export function EngineBatchSizeFields({ draft, onChange, gguf = true }: {
  draft: Pick<EngineAdvancedLoadDraft, "ggufBatchSize" | "ggufMicroBatchSize" | "maxImageTokens">;
  onChange: (patch: Partial<typeof draft>) => void;
  gguf?: boolean;
}) {
  return (<>
    {gguf ? <NumericField name="ggufBatchSize" draft={draft} onChange={onChange} /> : null}
    {gguf ? <NumericField name="ggufMicroBatchSize" draft={draft} onChange={onChange} /> : null}
    <NumericField name="maxImageTokens" draft={draft} onChange={onChange} />
  </>);
}

export function EngineExpertCacheField({ draft, onChange }: {
  draft: EngineAdvancedLoadDraft;
  onChange: (patch: EngineAdvancedLoadDraft) => void;
}) {
  return <NumericField name="moeCacheBytes" draft={draft} onChange={onChange} />;
}

function NumericField({ name, draft, onChange }: {
  name: keyof typeof advancedFieldLabels;
  draft: EngineAdvancedLoadDraft;
  onChange: (patch: EngineAdvancedLoadDraft) => void;
}) {
  const label = advancedFieldLabels[name];
  return (
    <label className="flex flex-col gap-1">
      <span className="first-letter:uppercase">{label}</span>
      <Input aria-label={label} className="w-36" inputMode="numeric" placeholder="Default"
        value={draft[name] ?? ""} onChange={(event) => onChange({ [name]: event.target.value })} />
    </label>
  );
}

export function EngineAdvancedLoadFields({ draft, onChange, gguf, mlx, vision, kvBits }: {
  draft: EngineAdvancedLoadDraft;
  onChange: (patch: EngineAdvancedLoadDraft) => void;
  gguf: boolean;
  mlx: boolean;
  vision: boolean;
  kvBits?: number | string;
}) {
  const quantizedKv = kvBits === 8 || kvBits === 4 || kvBits === "8" || kvBits === "4";
  return (
    <details className="basis-full">
      <summary className="cursor-pointer font-medium text-foreground">Advanced load options</summary>
      <div className="mt-2 flex flex-wrap items-end gap-3">
        <EngineAsymmetricKVFields draft={draft} onChange={onChange} allowTurbo={mlx} quantizedKv={quantizedKv} />
        <EngineBatchSizeFields draft={draft} onChange={onChange} gguf={gguf} />
        {gguf ? <NumericField name="kvPoolTokens" draft={draft} onChange={onChange} /> : null}
        {mlx ? (
          <>
            <NumericField name="kvHotCacheMB" draft={draft} onChange={onChange} />
            <Choice label="Smelt expert share (MLX)" value={draft.expertShare}
              values={[25, 50, 100].map((value) => ({ value, label: `${value}%` }))}
              onChange={(value) => onChange({ expertShare: value === undefined ? undefined : Number(value) as EngineAdvancedLoadDraft["expertShare"] })} />
            <label className="flex items-center gap-2">
              <Switch checked={draft.fusedDecode === true} onCheckedChange={(fusedDecode) => onChange({ fusedDecode })} />
              Fused one-token decode (MLX)
            </label>
          </>
        ) : null}
        {vision && mlx ? (
          <label className="flex items-center gap-2">
            <Switch checked={draft.textOnly === true} onCheckedChange={(textOnly) => onChange({ textOnly })} />
            Text-only VLM load
          </label>
        ) : null}
      </div>
    </details>
  );
}
