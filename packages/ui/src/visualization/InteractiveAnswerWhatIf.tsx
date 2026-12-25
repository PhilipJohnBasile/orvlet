import { useId, useMemo, useState } from "react";
import { ChevronDownIcon, ChevronUpIcon } from "lucide-react";
import { cn } from "@/components/lib/utils.js";
import { Button } from "@/components/ui/button.js";
import type { Theme } from "@/useTheme.js";
import { chartPaletteForTheme, SandboxedSvgImage } from "./ChartBlock.js";
import { FormFieldControl } from "./InteractiveAnswerForms.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import { renderChartSvg } from "./renderChartSvg.js";
import { ANSWER_DIAGRAM_HEIGHT, ANSWER_DIAGRAM_WIDTH, diagramShapeBounds } from "./interactiveAnswerDiagramModel.js";
import {
  whatIfRowAxis,
  formatWhatIfNumber,
  simulateWhatIf,
  whatIfAxisLabel,
  whatIfInspectedIndex,
  whatIfUnplottedState,
  whatIfValues,
  type WhatIfComponent,
  type WhatIfSimulation,
} from "./interactiveAnswerWhatIfModel.js";
import { whatIfChartDescription, whatIfChartSpec, whatIfHistogram } from "./interactiveAnswerWhatIfChart.js";
import { whatIfActivePreset } from "./interactiveAnswerWhatIfLinked.js";

// Linked what-if charts and bounded simulations (specs/intelligent-answers.md). The input values
// and the inspected row are the only state, held in the timeline's answer owner; the chart, the
// metrics and the inspected simulation state are derived from them on every render.

function endMessage(component: WhatIfComponent, simulation: WhatIfSimulation): string | null {
  const { end, rows } = simulation;
  if (end.kind === "halted") {
    return rows.length === 0
      ? `${end.label} has no finite value at the start for these inputs.`
      : `${end.label} is not a finite number at step ${end.step}, so the run stops there.`;
  }
  if (end.kind === "stopped") {
    const last = rows.at(-1)!;
    return `The run ended at ${whatIfAxisLabel(component)} ${whatIfRowAxis(component, last)}, when the stop condition fell below ${component.stopWhen!.below.toLocaleString("en-US")}.`;
  }
  return null;
}

const TONE_CLASSES = ["text-foreground-subtle", "text-primary", "text-success", "text-destructive", "text-foreground-subtle"];

/** The linked figure: every part takes the tone its expression picked for the current inputs. */
function WhatIfFigure({ component, tones }: { component: WhatIfComponent; tones: Record<string, number> }) {
  const figure = component.figure!;
  const toneName = (part: { id: string }) => figure.tones[tones[part.id] ?? 0]!;
  return (
    <figure className="min-w-0" data-whatif-figure="">
      <svg
        viewBox={`0 0 ${ANSWER_DIAGRAM_WIDTH} ${ANSWER_DIAGRAM_HEIGHT}`}
        className="block h-auto w-full max-w-full rounded-lg border border-border bg-card"
        role="img"
        aria-label={`${component.title} figure: ${figure.parts.map((part) => `${part.label}, ${toneName(part)}`).join("; ")}`}
      >
        {figure.parts.map((part, index) => {
          const tone = tones[part.id] ?? 0;
          const bounds = diagramShapeBounds(part.shape);
          const x = (bounds.left + bounds.right) / 2;
          const y = (bounds.top + bounds.bottom) / 2;
          return (
            <g
              key={part.id}
              data-whatif-part={part.id}
              data-whatif-tone={tone}
              className={TONE_CLASSES[tone]}
              stroke="currentColor"
              strokeWidth={tone === 0 || tone === 4 ? 2 : 4}
              strokeDasharray={tone === 4 ? "6 4" : undefined}
              fill="currentColor"
              fillOpacity={tone === 0 || tone === 4 ? 0.04 : 0.18}
            >
              <title>{`${part.label}: ${toneName(part)}`}</title>
              {part.shape.kind === "rect" ? (
                <rect x={part.shape.x} y={part.shape.y} width={part.shape.width} height={part.shape.height} rx={4} />
              ) : part.shape.kind === "ellipse" ? (
                <ellipse cx={x} cy={y} rx={part.shape.width / 2} ry={part.shape.height / 2} />
              ) : (
                <line x1={part.shape.x1} y1={part.shape.y1} x2={part.shape.x2} y2={part.shape.y2} />
              )}
              <circle cx={x} cy={y} r={12} className="fill-card" fillOpacity={1} strokeWidth={1} />
              <text x={x} y={y} textAnchor="middle" dominantBaseline="central" className="fill-foreground text-ui-xs" fillOpacity={1} stroke="none">
                {index + 1}
              </text>
            </g>
          );
        })}
      </svg>
      <figcaption className="mt-2">
        <ul className="grid min-w-0 grid-cols-1 gap-1 text-ui-caption sm:grid-cols-2" aria-live="polite">
          {figure.parts.map((part, index) => (
            <li key={part.id} className="min-w-0 break-words" data-whatif-part-state={part.id}>
              {index + 1}. {part.label}: <span className="font-medium">{toneName(part)}</span>
            </li>
          ))}
        </ul>
        <span className="mt-1 block text-ui-xs text-foreground-subtle">Schematic · not to scale</span>
      </figcaption>
    </figure>
  );
}

function DataTable({ component, simulation }: { component: WhatIfComponent; simulation: WhatIfSimulation }) {
  const unplotted = whatIfUnplottedState(component);
  return (
    <div className="max-h-72 max-w-full overflow-auto">
      <table className="w-full text-left text-ui-caption" data-whatif-data="">
        <caption className="sr-only">{`${component.title} data`}</caption>
        <thead>
          <tr>
            <th scope="col" className="border-b border-border p-2 font-medium">
              {whatIfAxisLabel(component)}
            </th>
            {component.series.map((series) => (
              <th scope="col" className="border-b border-border p-2 font-medium" key={`s:${series.label}`}>
                {series.label}
              </th>
            ))}
            {unplotted.map((variable) => (
              <th scope="col" className="border-b border-border p-2 font-medium" key={`v:${variable.id}`}>
                {variable.label}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {simulation.rows.map((row) => (
            <tr key={row.step}>
              <td className="border-b border-border/50 p-2 tabular-nums">{whatIfRowAxis(component, row)}</td>
              {component.series.map((series, index) => {
                const value = row.series[index];
                return (
                  <td className="border-b border-border/50 p-2 tabular-nums" key={`s:${series.label}`}>
                    {value === null || value === undefined ? "—" : formatWhatIfNumber(value, series)}
                  </td>
                );
              })}
              {unplotted.map((variable) => (
                <td className="border-b border-border/50 p-2 tabular-nums" key={`v:${variable.id}`}>
                  {formatWhatIfNumber(row.state[variable.id]!, variable)}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function AnswerWhatIf({
  component,
  stateKey,
  theme,
}: {
  component: WhatIfComponent;
  stateKey: string;
  theme?: Theme;
}) {
  const prefix = useId();
  const [state, update] = useAnswerInteractionState(stateKey);
  // Whether the data table is open is view chrome, like the block's own collapse control.
  const [showData, setShowData] = useState(false);
  const { values, simulation } = useMemo(() => {
    const validated = whatIfValues(component, state.values);
    return { values: validated, simulation: simulateWhatIf(component, validated) };
  }, [component, state.values]);
  const chart = useMemo(() => {
    const spec = whatIfChartSpec(component, simulation);
    if (!spec) return null;
    try {
      return renderChartSvg(spec, { ...chartPaletteForTheme(theme), background: "none" });
    } catch {
      return null;
    }
  }, [component, simulation, theme]);
  const index = whatIfInspectedIndex(simulation, state.step);
  const inspected = index >= 0 ? simulation.rows[index] : undefined;
  const axis = whatIfAxisLabel(component);
  const inspectedText = inspected ? `${axis} ${whatIfRowAxis(component, inspected)}` : "";
  const message = endMessage(component, simulation);
  const unplotted = whatIfUnplottedState(component);
  const activePreset = whatIfActivePreset(component, values);
  const histogram = whatIfHistogram(component, simulation);
  return (
    <div className="flex flex-col gap-4" data-whatif-steps={simulation.steps} data-whatif-rows={simulation.rows.length}>
      <div
        className="grid grid-cols-1 gap-3 sm:grid-cols-2"
        role="group"
        aria-label={`${component.title} inputs`}
      >
        {component.inputs.map((field) => (
          <FormFieldControl
            key={field.id}
            field={field}
            value={values[field.id]!}
            controlId={`${prefix}-${field.id}`}
            onChange={(value) =>
              update((current) => ({ ...current, values: { ...current.values, [field.id]: value } }))
            }
          />
        ))}
      </div>
      {component.presets ? (
        <div className="flex min-w-0 flex-wrap items-center gap-2" role="group" aria-label={`${component.title} presets`}>
          <span className="text-ui-caption text-foreground-subtle">Presets</span>
          {component.presets.map((preset, position) => (
            <Button
              key={preset.label}
              type="button"
              size="xs"
              variant={activePreset === position ? "secondary" : "outline"}
              aria-pressed={activePreset === position}
              data-whatif-preset={preset.label}
              onClick={() =>
                update((current) => ({ ...current, values: { ...current.values, ...preset.values }, step: undefined }))
              }
            >
              {preset.label}
            </Button>
          ))}
        </div>
      ) : null}
      {chart ? (
        <div className="w-full overflow-auto rounded-lg bg-card" data-whatif-chart="">
          <SandboxedSvgImage svg={chart} title={whatIfChartDescription(component)} />
        </div>
      ) : (
        <p className="text-ui-caption text-foreground-subtle" data-whatif-chart="">
          No values to plot for these inputs.
        </p>
      )}
      {histogram?.outside ? (
        <p className="text-ui-caption text-foreground-subtle" data-whatif-outside={histogram.outside}>
          {histogram.outside} {histogram.outside === 1 ? "value falls" : "values fall"} outside the histogram range.
        </p>
      ) : null}
      {component.figure ? <WhatIfFigure component={component} tones={simulation.tones} /> : null}
      {message ? (
        <p
          role="status"
          data-whatif-end={simulation.end.kind}
          className={cn(
            "text-ui-caption",
            simulation.end.kind === "halted" ? "text-destructive" : "text-foreground-subtle",
          )}
        >
          {message}
        </p>
      ) : null}
      {simulation.outputs.length ? (
        <dl className="grid grid-cols-1 gap-3 sm:grid-cols-2" aria-live="polite" aria-atomic="true">
          {simulation.outputs.map((line, position) => (
            <div className="min-w-0 rounded-lg bg-surface p-3" key={`${position}:${line.label}`}>
              <dt className="text-ui-caption text-foreground-subtle">{line.label}</dt>
              <dd
                className={cn(
                  "break-words text-ui-xl font-medium",
                  !line.available && "text-ui-base text-foreground-subtle",
                )}
                data-answer-output={line.label}
              >
                {line.value}
              </dd>
            </div>
          ))}
        </dl>
      ) : null}
      {simulation.notes.length ? (
        <div className="flex min-w-0 flex-col gap-1.5 rounded-lg bg-surface p-3" aria-live="polite" aria-atomic="true" data-whatif-notes="">
          {simulation.notes.map((note, position) => (
            <p key={position} className="whitespace-pre-wrap break-words text-ui-caption" data-whatif-note="">
              {note}
            </p>
          ))}
        </div>
      ) : null}
      {inspected && simulation.rows.length > 1 ? (
        <div className="flex flex-col gap-2 rounded-lg bg-surface p-3" data-whatif-inspector="">
          <div className="flex items-baseline justify-between gap-2">
            <label className="text-ui-caption" htmlFor={`${prefix}-inspect`}>
              Inspect step
            </label>
            <output
              htmlFor={`${prefix}-inspect`}
              className="text-ui-caption font-medium tabular-nums"
              data-whatif-inspected=""
            >
              {inspectedText}
            </output>
          </div>
          <input
            id={`${prefix}-inspect`}
            type="range"
            className="h-5 w-full accent-primary"
            min={0}
            max={simulation.rows.length - 1}
            step={1}
            value={index}
            aria-valuetext={inspectedText}
            onChange={(event) => {
              const next = Number(event.target.value);
              if (Number.isInteger(next) && next >= 0) update((current) => ({ ...current, step: next }));
            }}
          />
          <dl className="grid grid-cols-1 gap-2 sm:grid-cols-2" aria-live="polite" aria-atomic="true">
            {component.series.map((series, position) => {
              const value = inspected.series[position];
              return (
                <div className="min-w-0" key={`s:${series.label}`}>
                  <dt className="text-ui-caption text-foreground-subtle">{series.label}</dt>
                  <dd className="break-words text-ui-base font-medium tabular-nums" data-whatif-series={series.label}>
                    {value === null || value === undefined ? "—" : formatWhatIfNumber(value, series)}
                  </dd>
                </div>
              );
            })}
            {unplotted.map((variable) => (
              <div className="min-w-0" key={`v:${variable.id}`}>
                <dt className="text-ui-caption text-foreground-subtle">{variable.label}</dt>
                <dd className="break-words text-ui-base font-medium tabular-nums" data-whatif-state={variable.id}>
                  {formatWhatIfNumber(inspected.state[variable.id]!, variable)}
                </dd>
              </div>
            ))}
          </dl>
        </div>
      ) : null}
      {simulation.rows.length ? (
        <div className="flex flex-col gap-2">
          <div>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              aria-expanded={showData}
              onClick={() => setShowData((open) => !open)}
            >
              {showData ? <ChevronUpIcon className="size-3.5" /> : <ChevronDownIcon className="size-3.5" />}
              {showData ? "Hide data" : "Show data"}
            </Button>
          </div>
          {showData ? <DataTable component={component} simulation={simulation} /> : null}
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-ui-xs text-foreground-subtle">
          Illustrative model · simulated locally · values stay in this view
        </span>
        <Button
          type="button"
          variant="ghost"
          size="xs"
          onClick={() => update((current) => ({ ...current, values: {}, step: undefined }))}
        >
          Reset values
        </Button>
      </div>
    </div>
  );
}
