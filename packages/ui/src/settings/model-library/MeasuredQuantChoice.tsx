import { measuredQuantFamilyForRepository, recommendMeasuredQuant, type MeasuredQuantFamily } from "@orvlet/shared/measured-quant-choice";
import { MEASURED_QUANT_FAMILIES } from "./measuredQuantChoiceData.js";

const gb = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

/** Model details → "Measured on this Mac" (specs/measured-quant-choice.md, row 2615). Renders only recorded measurements. */
export function MeasuredQuantChoice({ repositoryId, families = MEASURED_QUANT_FAMILIES }: {
  repositoryId: string;
  families?: readonly MeasuredQuantFamily[];
}) {
  const family = measuredQuantFamilyForRepository(families, repositoryId);
  if (!family) return null;
  const choice = recommendMeasuredQuant(family);
  return (
    <section
      className="space-y-1 rounded-lg border border-border px-3 py-2"
      aria-label="Measured quantization choice"
      data-testid="model-library-measured-quant"
    >
      <h3 className="text-ui-sm font-medium text-foreground">Measured quantization choice</h3>
      <p className="text-ui-sm text-foreground-subtle">
        {family.family}, measured on {family.measuredOn.chip} ({Math.round(family.measuredOn.ramBytes / 1024 ** 3)} GB) on{" "}
        {family.measuredOn.date}. {family.limits}
      </p>
      <table className="w-full text-ui-sm text-foreground">
        <thead>
          <tr className="text-left text-foreground-subtle">
            <th scope="col">Quantization</th>
            <th scope="col">Decode tok/s</th>
            <th scope="col">Coding check</th>
            <th scope="col">Size</th>
          </tr>
        </thead>
        <tbody>
          {family.runs.map((run) => (
            <tr key={run.repositoryId} data-recommended={choice?.recommended === run ? "true" : undefined}>
              <td>
                {run.quantization}
                {choice?.recommended === run ? " (recommended)" : ""}
              </td>
              <td>{run.decodeTokensPerSecond.toFixed(1)}</td>
              <td>
                {run.codingPassed} of {run.codingTotal}
              </td>
              <td>{gb(run.sizeBytes)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="text-ui-sm text-foreground">
        {choice ? choice.reason : "Only one quantization was measured, so no choice is recommended."}
      </p>
    </section>
  );
}
