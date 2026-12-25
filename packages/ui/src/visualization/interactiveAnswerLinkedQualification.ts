// Graders for the linked what-if qualification cases (row 1471; specs/intelligent-answers.md,
// "Real-model qualification"). Each grader drives the model's card exactly as the renderer does
// (validated values, the bounded simulation, the derived chart, notes and figure tones) and checks
// it against a known case. Pure: no I/O, network or React; imports stay relative for the runner.
import { toNumber } from "./chartSpec.js";
import { answerFieldNumbers, answerOptionLabel, snapRangeValue, type FormField, type FormValue } from "./interactiveAnswerFormModel.js";
import { evaluateAnswerExpression } from "./interactiveAnswerPrimitives.js";
import { whatIfChartSpec, whatIfHistogram } from "./interactiveAnswerWhatIfChart.js";
import { whatIfActivePreset } from "./interactiveAnswerWhatIfLinked.js";
import {
  simulateWhatIf,
  whatIfValues,
  WHATIF_STEP_NAME,
  type WhatIfComponent,
  type WhatIfSimulation,
} from "./interactiveAnswerWhatIfModel.js";

export type LinkedWhatIfScenario = "samplingDistribution" | "gdpShare" | "montyHall" | "zeroReturn";

/** The standard deviation of one fair six-sided die roll, √(35/12). */
export const DIE_STANDARD_DEVIATION = Math.sqrt(35 / 12);

interface Run {
  values: Record<string, FormValue>;
  simulation: WhatIfSimulation;
  /** Each output's number at the last row, as the card evaluates it; null when unavailable. */
  outputs: Array<number | null>;
  /** Everything the card says in words at these values: notes, output labels and output values. */
  text: string;
  /** The derived chart's data rows (empty when nothing is plotted). */
  chartRows: Array<Record<string, unknown>>;
}

function run(component: WhatIfComponent, stored: Record<string, FormValue> = {}): Run {
  const values = whatIfValues(component, stored);
  const simulation = simulateWhatIf(component, values);
  const last = simulation.rows.at(-1);
  const names = { ...answerFieldNumbers(component.inputs, values), ...last?.state, [WHATIF_STEP_NAME]: last?.step ?? 0 };
  const outputs = (component.outputs ?? []).map((output, index) =>
    simulation.outputs[index]?.available ? evaluateAnswerExpression(output.expression, names) : null,
  );
  const text = [...simulation.notes, ...simulation.outputs.map((line) => `${line.label}: ${line.value}`)].join("\n");
  return { values, simulation, outputs, text, chartRows: whatIfChartSpec(component, simulation)?.rows ?? [] };
}

const near = (value: number | null | undefined, expected: number, relative: number) =>
  typeof value === "number" && Math.abs(value - expected) <= relative * Math.max(1, Math.abs(expected));

/** The value an input takes for `target`: the nearest valid range value, or the option naming it. */
function inputValue(field: FormField, target: number): FormValue | null {
  if (field.kind === "range") {
    const snapped = snapRangeValue(field, target);
    return snapped !== null && near(snapped, target, 1e-9) ? snapped : null;
  }
  if (field.kind === "select") {
    const word = new RegExp(`(?:^|\\D)${target}(?:\\D|$)`, "u");
    const option = field.options.find((candidate) => word.test(answerOptionLabel(candidate)));
    return option ? answerOptionLabel(option) : null;
  }
  return null;
}

/** The range input whose default is `value` (or `value` / 100 when `percent`). */
function inputWithDefault(component: WhatIfComponent, value: number, percent = false): FormField | undefined {
  return component.inputs.find(
    (field) => field.kind === "range" && (near(field.value, value, 1e-6) || (percent && near(field.value, value / 100, 1e-6))),
  );
}

const standardDeviation = (values: number[]) => {
  const mean = values.reduce((sum, value) => sum + value, 0) / values.length;
  return Math.sqrt(values.reduce((sum, value) => sum + (value - mean) ** 2, 0) / values.length);
};

function samplingDistribution(component: WhatIfComponent): string[] {
  const reasons: string[] = [];
  const presets = component.presets ?? [];
  const histogram = component.histogram;
  if (!histogram) reasons.push("No histogram of the simulated sample means.");
  const sizes = [5, 30, 100];
  const field = component.inputs.find((input) =>
    sizes.every((size) => presets.some((preset) => preset.values[input.id] === size)),
  );
  if (!field) return [...reasons, "No input with presets for 5, 30 and 100 rolls."];
  const spreads: number[] = [];
  let standardError: number | null = null;
  for (const size of sizes) {
    const index = presets.findIndex((preset) => preset.values[field.id] === size);
    const result = run(component, { ...whatIfValues(component), ...presets[index]!.values });
    if (whatIfActivePreset(component, result.values) !== index) reasons.push(`The ${size}-roll preset is not shown as selected after choosing it.`);
    if (result.simulation.end.kind === "halted") reasons.push(`The ${size}-roll simulation halts.`);
    const expected = DIE_STANDARD_DEVIATION / Math.sqrt(size);
    const output = result.outputs.findIndex((value) => near(value, expected, 0.03));
    if (output < 0) reasons.push(`No output equals σ/√n = ${expected.toFixed(3)} for ${size} rolls.`);
    else {
      if (standardError !== null && standardError !== output) reasons.push("The standard error moves between outputs.");
      standardError = output;
      const shown = result.simulation.outputs[output]!.value;
      if (!result.simulation.notes.some((note) => note.includes(shown)))
        reasons.push(`No caption states the ${size}-roll standard error (${shown}).`);
    }
    if (histogram) {
      const bins = whatIfHistogram(component, result.simulation)!;
      if (!bins.bins.some((bin) => bin.count > 0)) reasons.push(`The ${size}-roll histogram is empty.`);
      const series = component.series.findIndex((entry) => entry.label === histogram.series);
      const means = result.simulation.rows.flatMap((row) => (typeof row.series[series] === "number" ? [row.series[series]!] : []));
      spreads.push(means.length > 1 ? standardDeviation(means) : NaN);
    }
  }
  if (histogram && !(spreads[2]! < spreads[1]! && spreads[1]! < spreads[0]!))
    reasons.push(`The plotted sample means do not narrow as the sample grows (spreads ${spreads.map((value) => value.toFixed(3)).join(", ")}).`);
  return reasons;
}

function gdpShare(component: WhatIfComponent): string[] {
  const reasons: string[] = [];
  const investment = inputWithDefault(component, 5.3);
  for (const value of [18.8, 4.6, -0.9]) if (!inputWithDefault(component, value)) reasons.push(`No input starts at ${value}.`);
  if (!investment) return [...reasons, "No investment input starting at 5.3."];
  const changed = inputValue(investment, 6.3) ?? inputValue(investment, 6);
  if (typeof changed !== "number") return [...reasons, "Investment cannot be set to 6.3 or 6."];
  const cases = [
    { label: "the given values", stored: {}, investment: 5.3 },
    { label: `investment ${changed}`, stored: { [investment.id]: changed }, investment: changed },
  ];
  for (const known of cases) {
    const result = run(component, { ...whatIfValues(component), ...known.stored });
    const total = 27.8 - 5.3 + known.investment;
    const share = known.investment / total;
    if (!result.outputs.some((value) => near(value, total, 1e-3))) reasons.push(`No output equals the total ${total.toFixed(2)} at ${known.label}.`);
    if (!result.outputs.some((value) => near(value, share * 100, 2e-3) || near(value, share, 2e-3)))
      reasons.push(`No output equals investment's share ${(share * 100).toFixed(2)}% at ${known.label}.`);
    if (!result.chartRows.some((row) => Object.values(row).some((cell) => near(toNumber(cell), known.investment, 1e-6))))
      reasons.push(`The chart does not plot investment ${known.investment} at ${known.label}.`);
  }
  return reasons;
}

function montyHall(component: WhatIfComponent, source: string): string[] {
  const reasons: string[] = [];
  if (/"rand"/u.test(source)) reasons.push("The enumerated scenarios use rand.");
  const parts = component.figure?.parts ?? [];
  if (parts.length < 3) reasons.push("No figure with the three doors.");
  const field = component.inputs.find((input) => [1, 2, 3].every((door) => inputValue(input, door) !== null));
  if (!field) return [...reasons, "No input chooses the car's door 1, 2 or 3."];
  const toneSets = new Set<string>();
  for (const door of [1, 2, 3]) {
    const result = run(component, { ...whatIfValues(component), [field.id]: inputValue(field, door)! });
    toneSets.add(JSON.stringify(result.simulation.tones));
    const opened = door === 1 ? null : 5 - door;
    if (opened !== null && !new RegExp(`door\\s*${opened}\\b`, "iu").test(result.text))
      reasons.push(`With the car behind Door ${door}, nothing says the host opens Door ${opened}.`);
    const winner = door === 1 ? /\b(stay|stays|staying|stick|keep)\b/iu : /\bswitch(es|ing)?\b/iu;
    if (!winner.test(result.text)) reasons.push(`With the car behind Door ${door}, nothing says ${door === 1 ? "staying" : "switching"} wins.`);
  }
  if (parts.length >= 3 && toneSets.size < 3) reasons.push("The figure does not differ for the three car positions.");
  return reasons;
}

function zeroReturn(component: WhatIfComponent): string[] {
  const reasons: string[] = [];
  const rate = inputWithDefault(component, 7, true);
  if (!rate) return ["No return input starting at 7%."];
  const zero = inputValue(rate, 0);
  if (zero === null) return ["The return cannot be set to 0%."];
  const atDefault = run(component);
  const end = 6_000 * ((1.07 ** 30 - 1) / 0.07);
  if (!atDefault.outputs.some((value) => near(value, end, 0.01) || near(value, end * 1.07, 0.01)))
    reasons.push(`No output equals the 7% final balance (about $${Math.round(end).toLocaleString("en-US")}).`);
  const result = run(component, { ...whatIfValues(component), [rate.id]: zero });
  const contributions = result.outputs.filter((value) => near(value, 180_000, 1e-6)).length;
  if (contributions < 2) reasons.push("At 0% the final balance and the contributions are not both $180,000.");
  if (!result.outputs.some((value) => near(value, 0, 1e-6))) reasons.push("At 0% no output shows zero growth.");
  const last = result.simulation.rows.at(-1);
  if (!last) return [...reasons, "Nothing is plotted at 0%."];
  if (!last.series.some((value) => near(value, 180_000, 1e-6))) reasons.push("At 0% the plotted balance does not end at $180,000.");
  component.series.forEach((series, index) => {
    if (/growth|interest|gain|return|earning/iu.test(series.label) && !near(last.series[index], 0, 1e-6))
      reasons.push(`At 0% the plotted "${series.label}" is not zero.`);
  });
  return reasons;
}

/** Failure reasons for a what-if card against a known linked case; empty when it passes. */
export function gradeLinkedWhatIf(component: WhatIfComponent, scenario: LinkedWhatIfScenario): string[] {
  const source = JSON.stringify(component);
  switch (scenario) {
    case "samplingDistribution":
      return samplingDistribution(component);
    case "gdpShare":
      return gdpShare(component);
    case "montyHall":
      return montyHall(component, source);
    case "zeroReturn":
      return zeroReturn(component);
  }
}
