// The preference objective choice of a pair-based (DPO family) training job (row 2794, specs/train-preference-objectives-row2794.md).
import { PREFERENCE_OBJECTIVES, PREFERENCE_OBJECTIVE_LABELS } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";

export function TrainPreferenceObjectiveSelect(props: { value: string; onChange: (value: string) => void }) {
  return (
    <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
      Preference objective
      <Select value={props.value} onValueChange={props.onChange}>
        <SelectTrigger aria-label="Preference objective" className="w-64" data-testid="train-preference-objective"><SelectValue /></SelectTrigger>
        <SelectContent>
          {PREFERENCE_OBJECTIVES.map((objective) => <SelectItem key={objective} value={objective}>{PREFERENCE_OBJECTIVE_LABELS[objective]}</SelectItem>)}
        </SelectContent>
      </Select>
    </label>
  );
}
