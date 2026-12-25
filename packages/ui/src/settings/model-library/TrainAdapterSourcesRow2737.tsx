/**
 * Train → Adapters → Training sources (specs/training-source-ledger.md, row 2737): each source an adapter was trained
 * on is recorded with a licence, a lane (ship, research-only, held) and where it came from. The adapter carries the
 * label that follows from them; an adapter with any source outside the ship lane, or none recorded, is research-only.
 */
import { useState } from "react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { adapterSourceLabel, type TrainingAdapterView } from "@orvlet/shared";
import { Badge } from "@/components/ui/badge.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { TrainCall } from "./trainCall.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

type Lane = "ship" | "research-only" | "held";
interface Row {
  id: string;
  license: string;
  lane: Lane;
  provenance: string;
}

const LANE_LABEL: Record<Lane, string> = { ship: "Ship", "research-only": "Research only", held: "Held" };

export function TrainAdapterSources({ view, call, disabled }: { view: TrainingAdapterView; call: TrainCall; disabled: boolean }) {
  const record = view.record;
  const label = adapterSourceLabel(record.trainingSources);
  const [editing, setEditing] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const open = () => {
    setRows((record.trainingSources ?? []).map((source) => ({ ...source })));
    setError(null);
    setEditing(true);
  };
  const update = (index: number, patch: Partial<Row>) => setRows((current) => current.map((row, at) => (at === index ? { ...row, ...patch } : row)));
  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const result = await call({ op: "setAdapterSources", adapterId: record.id, sources: rows });
      if (!result.ok) throw new Error(result.error ?? "The sources were not saved.");
      setEditing(false);
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : String(saveError));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="space-y-1" data-testid="train-adapter-sources">
      <div className="flex flex-wrap items-center gap-2">
        <Badge
          variant={label.label === "shippable" ? "secondary" : "outline"}
          data-testid="train-adapter-source-label"
          data-label={label.label}
          title={label.reason}
        >
          {label.label === "shippable" ? "Shippable" : "Research only"}
        </Badge>
        <span className="text-ui-xs text-foreground-subtle" data-testid="train-adapter-source-reason">{label.reason}</span>
        <Button type="button" size="sm" variant="ghost" disabled={disabled || editing} data-testid="train-adapter-sources-edit" onClick={open}>
          Training sources…
        </Button>
      </div>
      {editing ? (
        <div className="space-y-2 rounded-md border border-border p-2" data-testid="train-adapter-sources-editor">
          {rows.length === 0 ? <p className="text-ui-xs text-foreground-subtle">No sources yet. Add every dataset or file this adapter was trained on.</p> : null}
          {rows.map((row, index) => (
            <div key={index} className="flex flex-wrap items-center gap-2" data-testid="train-adapter-source-row">
              <Input className="h-7 w-36" placeholder="Source name" aria-label="Source name" value={row.id} onChange={(event) => update(index, { id: event.target.value })} />
              <Input className="h-7 w-32" placeholder="Licence" aria-label="Licence" value={row.license} onChange={(event) => update(index, { license: event.target.value })} />
              <Select value={row.lane} onValueChange={(nextValue) => update(index, { lane: nextValue as Lane })}>
<SelectTrigger size="sm" className="h-7 text-ui-sm" aria-label="Lane">
<SelectValue />
</SelectTrigger>
<SelectContent>
                {(Object.keys(LANE_LABEL) as Lane[]).map((lane) => (
                  <SelectItem value={lane} key={lane}>{LANE_LABEL[lane]}</SelectItem>
                ))}
              </SelectContent>
</Select>
              <Input className="h-7 min-w-48 flex-1" placeholder="Where it came from" aria-label="Provenance" value={row.provenance} onChange={(event) => update(index, { provenance: event.target.value })} />
              <Button type="button" size="icon-sm" variant="ghost" aria-label="Remove source" onClick={() => setRows((current) => current.filter((_, at) => at !== index))}>
                <Trash2Icon />
              </Button>
            </div>
          ))}
          <div className="flex items-center gap-2">
            <Button type="button" size="sm" variant="outline" data-testid="train-adapter-source-add" onClick={() => setRows((current) => [...current, { id: "", license: "", lane: "ship", provenance: "" }])}>
              <PlusIcon className="size-3.5" />
              Add source
            </Button>
            <Button type="button" size="sm" disabled={saving} data-testid="train-adapter-sources-save" onClick={() => void save()}>
              Save sources
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={saving} onClick={() => setEditing(false)}>
              Cancel
            </Button>
          </div>
          {error ? <p role="alert" className="text-ui-sm text-destructive">{error}</p> : null}
        </div>
      ) : null}
    </div>
  );
}
