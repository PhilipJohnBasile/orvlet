/**
 * Offers the hard-band datasets that the Verifier lab wrote (row 2798) in the New fine-tune dataset step. Choosing one loads it
 * like a chosen file, so it is validated the same way.
 */
import { useEffect, useState } from "react";
import type { BandedDataset } from "@orvlet/shared";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { TrainCall } from "./trainCall.js";
import { labRequest } from "./trainVerifierLabModel.js";

/** The Verifier lab dispatches this on `window` after it writes a hard-band file. */
export const BANDED_DATASETS_CHANGED = "orvlet:banded-datasets-changed";

export function TrainBandedDatasetPicker({ call, disabled, onPick }: { call: TrainCall; disabled: boolean; onPick: (path: string) => void }) {
  const [datasets, setDatasets] = useState<readonly BandedDataset[]>([]);
  useEffect(() => {
    let live = true;
    const refresh = () => void call(labRequest({ action: "list" })).then((result) => { if (live) setDatasets(result.verifierLab?.bandedDatasets ?? []); }, () => undefined);
    refresh();
    window.addEventListener(BANDED_DATASETS_CHANGED, refresh);
    return () => { live = false; window.removeEventListener(BANDED_DATASETS_CHANGED, refresh); };
  }, [call]);
  if (datasets.length === 0) return null;
  return (
    <Select value="" onValueChange={onPick} disabled={disabled}>
      <SelectTrigger aria-label="Hard-band datasets" className="w-64" data-testid="train-banded-datasets"><SelectValue placeholder="Hard-band datasets" /></SelectTrigger>
      <SelectContent>
        {datasets.map((item) => <SelectItem key={item.path} value={item.path}>{`${item.path.split("/").at(-1)} (${item.hardRows} of ${item.sourceRows} rows)`}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
