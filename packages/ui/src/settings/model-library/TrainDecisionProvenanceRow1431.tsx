/**
 * Row 1431: the label rights declaration a decision-training run records with its adapter
 * (specs/system-one-decision-training-v153-row-1431.md). Rendered by TrainNewJobCard only for
 * the decision method; the parsed declaration travels in the startTraining request.
 */
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";

export interface DecisionProvenanceForm {
  rightsBasis: string;
  spdxLicense: string;
  labelSource: string;
  labelOwner: string;
  labelMethod: string;
  rightsConfirmed: boolean;
  noJevOutputs: boolean;
}

export function TrainDecisionProvenanceRow1431({ provenance, onChange }: { provenance: DecisionProvenanceForm; onChange: (next: DecisionProvenanceForm) => void }) {
  const set = (patch: Partial<DecisionProvenanceForm>) => onChange({ ...provenance, ...patch });
  return (
    <div className="space-y-3" data-testid="train-decision-provenance">
      <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
        Decision training fits the candidate-letter distribution of each prepared example (log loss plus a Brier term) and never opens the prepared test split. The trained adapter is scored only when you load it yourself; nothing routes through it automatically. Record where the labels came from:
      </p>
      <div className="flex flex-wrap items-end gap-3">
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Rights basis
          <Select value={provenance.rightsBasis} onValueChange={(rightsBasis) => set({ rightsBasis })}>
            <SelectTrigger aria-label="Label rights basis" className="w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="owned">My own labels</SelectItem>
              <SelectItem value="licensed">Licensed third-party labels</SelectItem>
            </SelectContent>
          </Select>
        </label>
        {provenance.rightsBasis === "licensed" ? (
          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            SPDX license
            <Input value={provenance.spdxLicense} aria-label="SPDX license" className="w-48" onChange={(event) => set({ spdxLicense: event.target.value })} />
          </label>
        ) : null}
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Label source
          <Input value={provenance.labelSource} aria-label="Label source" className="w-64" onChange={(event) => set({ labelSource: event.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          Label owner
          <Input value={provenance.labelOwner} aria-label="Label owner" className="w-64" onChange={(event) => set({ labelOwner: event.target.value })} />
        </label>
        <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
          How the labels were made
          <Input value={provenance.labelMethod} aria-label="Label method" className="w-64" onChange={(event) => set({ labelMethod: event.target.value })} />
        </label>
      </div>
      <div className="flex flex-wrap gap-4">
        <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <Switch checked={provenance.rightsConfirmed} aria-label="Confirm label rights" onCheckedChange={(checked) => set({ rightsConfirmed: checked })} />
          I confirm I have the right to train on these labels
        </label>
        <label className="flex items-center gap-2 text-ui-sm text-foreground-subtle">
          <Switch checked={provenance.noJevOutputs} aria-label="Confirm labels contain no Jev outputs" onCheckedChange={(checked) => set({ noJevOutputs: checked })} />
          These labels contain no Jev service outputs
        </label>
      </div>
    </div>
  );
}
