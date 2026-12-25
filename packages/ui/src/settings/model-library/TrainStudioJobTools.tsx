/** Model Studio tools under the New fine-tune form: idle-only training (row 2809) and sweeps (row 2810). */
import type { TrainingHyperparameters } from "@orvlet/shared";
import { TrainStudioBackground } from "./TrainStudioBackgroundRow2809.js";
import { TrainStudioPreflight } from "./TrainStudioPreflightRow2807.js";
import { TrainStudioSweep } from "./TrainStudioSweepRow2810.js";
import type { TrainCall } from "./trainCall.js";

export function TrainStudioJobTools(props: {
  call: TrainCall;
  model: string;
  name: string;
  hyperparameters: TrainingHyperparameters | undefined;
  source: { datasetPath: string } | { preparedDatasetId: string } | undefined;
  disabled: boolean;
  sft: boolean;
}) {
  const { sft, ...rest } = props;
  return (
    <>
      {sft ? <TrainStudioPreflight key={props.model} call={props.call} model={props.model} source={props.source} hyperparameters={props.hyperparameters} disabled={props.disabled} /> : null}
      <TrainStudioBackground call={props.call} />
      {sft ? <TrainStudioSweep {...rest} /> : null}
    </>
  );
}
