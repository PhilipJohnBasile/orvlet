import { useId } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  fromSelectValue,
  toSelectValue,
} from "@/components/ui/select.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  ANSWER_DIAGRAM_HEIGHT,
  ANSWER_DIAGRAM_WIDTH,
  answerDiagramAdjacentStage,
  answerDiagramPartPosition,
  answerDiagramStageLesson,
  answerDiagramStagePosition,
  answerDiagramState,
  type DiagramComponent,
  type DiagramInteraction,
} from "./interactiveAnswerDiagramModel.js";

function PartShape({ shape }: { shape: DiagramComponent["parts"][number]["shape"] }) {
  switch (shape.kind) {
    case "rect": return <rect x={shape.x} y={shape.y} width={shape.width} height={shape.height} rx={4} />;
    case "ellipse": return <ellipse cx={shape.x + shape.width / 2} cy={shape.y + shape.height / 2} rx={shape.width / 2} ry={shape.height / 2} />;
    case "line": return <line x1={shape.x1} y1={shape.y1} x2={shape.x2} y2={shape.y2} />;
  }
}

export function AnswerDiagram({ component, stateKey }: { component: DiagramComponent; stateKey: string }) {
  const prefix = useId();
  const [state, update] = useAnswerInteractionState(stateKey);
  const { selectedPart, stage, separation, separable, categories, filterable, category, visibleParts } = answerDiagramState(component, state.diagram);
  const visibleIds = new Set(visibleParts.map((part) => part.id));
  const stageHiddenByFilter = Boolean(stage && category && !stage.parts.some((id) => visibleIds.has(id)));
  const change = (values: DiagramInteraction) => update((current) => ({ ...current, diagram: { ...current.diagram, ...values } }));
  const position = answerDiagramStagePosition(component, stage?.id);
  const lesson = stage ? answerDiagramStageLesson(stage) : undefined;
  const move = (step: -1 | 1) => {
    const next = answerDiagramAdjacentStage(component, stage?.id, step);
    if (next) change({ stage: next.id, selectedPart: next.parts[0] });
  };
  return (
    <div className="min-w-0 space-y-3">
      {component.stages && position ? (
        <div className="min-w-0 space-y-2">
          <label className="block text-ui-caption" htmlFor={`${prefix}-stage`}>Illustrated stage</label>
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Button variant="outline" size="xs" aria-label="Previous stage" disabled={position.first} onClick={() => move(-1)}>Previous</Button>
            <Select
              value={toSelectValue(stage?.id ?? "")}
              onValueChange={(value) => {
                const next = component.stages!.find((entry) => entry.id === fromSelectValue(value))!;
                change({ stage: next.id, selectedPart: next.parts[0] });
              }}
            >
              <SelectTrigger id={`${prefix}-stage`} className="min-w-0 max-w-full flex-1 justify-between">
                <SelectValue placeholder="Select a stage" />
              </SelectTrigger>
              <SelectContent>
                {component.stages.map((entry, index) => <SelectItem key={entry.id} value={entry.id}>{index + 1}. {entry.label}</SelectItem>)}
              </SelectContent>
            </Select>
            <Button variant="outline" size="xs" aria-label="Next stage" disabled={position.last} onClick={() => move(1)}>Next</Button>
          </div>
          <p className="text-ui-xs text-foreground-subtle" data-diagram-progress aria-live="polite">
            Stage {position.index + 1} of {position.count}
          </p>
          <p className="whitespace-pre-wrap break-words text-ui-caption" aria-live="polite" data-diagram-stage={stage?.id}>{stage?.text}</p>
          {lesson?.hint ? (
            <p className="whitespace-pre-wrap break-words text-ui-xs text-foreground-subtle" data-diagram-hint={stage?.id}>
              <span className="font-medium text-foreground">Hint:</span> {lesson.hint}
            </p>
          ) : null}
        </div>
      ) : null}
      {filterable ? (
        <div className="flex min-w-0 flex-wrap gap-2" role="group" aria-label="Filter parts by category">
          <Button size="xs" variant={category === undefined ? "secondary" : "outline"} aria-pressed={category === undefined}
            onClick={() => change({ category: undefined })}>All</Button>
          {categories.map((entry) => (
            <Button key={entry} size="xs" variant={category === entry ? "secondary" : "outline"} aria-pressed={category === entry}
              className="h-auto max-w-full whitespace-normal break-words text-left" onClick={() => change({ category: entry })}>
              <span className="min-w-0 break-words">{entry}</span>
            </Button>
          ))}
        </div>
      ) : null}
      {stageHiddenByFilter ? (
        <p className="whitespace-pre-wrap break-words text-ui-caption text-foreground-subtle" role="note">None of this stage's parts is in the selected category.</p>
      ) : null}
      <figure className="min-w-0">
        <svg
          viewBox={`0 0 ${ANSWER_DIAGRAM_WIDTH} ${ANSWER_DIAGRAM_HEIGHT}`}
          className="block h-auto w-full max-w-full rounded-lg border border-border bg-card"
          role="group"
          aria-label={`${component.title} schematic`}
        >
          {component.parts.map((part, index) => {
            if (!visibleIds.has(part.id)) return null;
            const position = answerDiagramPartPosition(part, separation);
            const markerX = Math.max(14 - position.x, Math.min(ANSWER_DIAGRAM_WIDTH - 14 - position.x, position.centerX));
            const markerY = Math.max(14 - position.y, Math.min(ANSWER_DIAGRAM_HEIGHT - 14 - position.y, position.centerY));
            const selected = part.id === selectedPart.id;
            const highlighted = stage?.parts.includes(part.id) ?? false;
            return (
              <g
                key={part.id}
                transform={`translate(${position.x} ${position.y})`}
                role="button"
                tabIndex={0}
                aria-label={`Inspect ${part.label}`}
                aria-pressed={selected}
                data-diagram-part={part.id}
                data-stage-highlight={highlighted}
                className={`cursor-pointer outline-none focus-visible:stroke-ring ${selected || highlighted ? "text-foreground" : "text-foreground-subtle"}`}
                stroke="currentColor"
                strokeWidth={selected ? 4 : 2}
                fill="currentColor"
                fillOpacity={selected ? 0.18 : highlighted ? 0.1 : 0.03}
                onClick={() => change({ selectedPart: part.id })}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    change({ selectedPart: part.id });
                  }
                }}
              >
                <title>{part.label}</title>
                <PartShape shape={part.shape} />
                <circle cx={markerX} cy={markerY} r={12} className="fill-card" fillOpacity={1} strokeWidth={1} />
                <text x={markerX} y={markerY} textAnchor="middle" dominantBaseline="central" className="text-ui-xs" stroke="none" fillOpacity={1}>{index + 1}</text>
              </g>
            );
          })}
        </svg>
        <figcaption className="mt-1 flex min-w-0 flex-wrap gap-x-2 text-ui-xs text-foreground-subtle">
          {lesson?.caption ? <span className="min-w-0 break-words text-foreground" data-diagram-caption={stage?.id}>{lesson.caption}</span> : null}
          <span>Schematic · not to scale</span>
        </figcaption>
      </figure>
      {separable ? (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Button variant="outline" size="xs" aria-pressed={separation === 0} onClick={() => change({ separation: 0 })}>Assembled</Button>
            <Button variant="outline" size="xs" aria-pressed={separation === 100} onClick={() => change({ separation: 100 })}>Separated</Button>
          </div>
          <label className="flex min-w-0 flex-wrap items-center gap-2 text-ui-caption" htmlFor={`${prefix}-separation`}>
            Separation <span>{Math.round(separation)}%</span>
          </label>
          <input id={`${prefix}-separation`} type="range" min={0} max={100} step={1} value={separation}
            className="block w-full min-w-0 accent-primary" onChange={(event) => change({ separation: Number(event.target.value) })} />
        </div>
      ) : null}
      <div className="flex min-w-0 flex-wrap gap-2" role="group" aria-label="Diagram parts">
        {component.parts.map((part, index) => visibleIds.has(part.id) ? (
          <Button key={part.id} size="xs" variant={selectedPart.id === part.id ? "secondary" : "outline"}
            className="h-auto max-w-full whitespace-normal break-words text-left" aria-pressed={selectedPart.id === part.id}
            onClick={() => change({ selectedPart: part.id })}><span className="min-w-0 break-words">{index + 1}. {part.label}</span></Button>
        ) : null)}
      </div>
      <div className="min-w-0 rounded-lg bg-surface p-3" aria-live="polite" aria-atomic="true" data-diagram-detail={selectedPart.id}>
        <h4 className="break-words text-ui-base font-medium">{selectedPart.label}</h4>
        <p className="mt-1 whitespace-pre-wrap break-words text-ui-caption text-foreground-subtle">{selectedPart.description}</p>
      </div>
      <div className="flex justify-end">
        <Button variant="ghost" size="xs" onClick={() => update((current) => ({ ...current, diagram: {} }))}>Reset diagram</Button>
      </div>
    </div>
  );
}
