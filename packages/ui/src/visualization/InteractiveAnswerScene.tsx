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
  ANSWER_SCENE_HEIGHT,
  ANSWER_SCENE_WIDTH,
  SCENE_WHOLE,
  answerSceneState,
  applySceneSwatch,
  sceneLabelInk,
  sceneShapeBounds,
  type SceneComponent,
  type SceneRegion,
} from "./interactiveAnswerSceneModel.js";

function RegionShape({ shape }: { shape: SceneRegion["shape"] }) {
  switch (shape.kind) {
    case "rect": return <rect x={shape.x} y={shape.y} width={shape.width} height={shape.height} rx={2} />;
    case "ellipse": return <ellipse cx={shape.x + shape.width / 2} cy={shape.y + shape.height / 2} rx={shape.width / 2} ry={shape.height / 2} />;
    case "polygon": return <polygon points={shape.points.map(([x, y]) => `${x},${y}`).join(" ")} />;
  }
}

/** A local scene preview: swatches recolor one chosen region or every recolorable region. */
export function AnswerScene({ component, stateKey }: { component: SceneComponent; stateKey: string }) {
  const prefix = useId();
  const [state, update] = useAnswerInteractionState(stateKey);
  const view = answerSceneState(component, state.scene);
  const targetLabel = view.target === SCENE_WHOLE
    ? "Whole scene"
    : view.recolorable.find((region) => region.id === view.target)!.label;
  return (
    <div className="min-w-0 space-y-3">
      <figure className="min-w-0">
        <svg
          viewBox={`0 0 ${ANSWER_SCENE_WIDTH} ${ANSWER_SCENE_HEIGHT}`}
          className="block h-auto w-full max-w-full rounded-lg border border-border bg-card"
          role="img"
          aria-label={`${component.title} preview: ${component.regions.map((region) => `${region.label} ${view.chosen.get(region.id)?.label ?? view.fills.get(region.id)}`).join(", ")}`}
        >
          {component.regions.map((region, index) => {
            const fill = view.fills.get(region.id)!;
            const targeted = !region.fixed && (view.target === SCENE_WHOLE || view.target === region.id);
            return (
              <g
                key={region.id}
                data-scene-region={region.id}
                data-scene-fill={fill}
                data-scene-targeted={targeted}
                fill={fill}
                stroke="currentColor"
                strokeWidth={targeted && view.target !== SCENE_WHOLE ? 3 : 1}
                className={targeted && view.target !== SCENE_WHOLE ? "text-foreground" : "text-foreground-subtle"}
              >
                <title>{region.label}</title>
                <RegionShape shape={region.shape} />
                {region.fixed ? null : <RegionMarker region={region} fill={fill} number={index + 1} />}
              </g>
            );
          })}
        </svg>
        <figcaption className="mt-1 text-ui-xs text-foreground-subtle">Illustrative preview · colors on screen differ from real materials</figcaption>
      </figure>
      <div className="min-w-0 space-y-2">
        <label className="block text-ui-caption" htmlFor={`${prefix}-target`}>Apply colors to</label>
        <Select
          value={toSelectValue(view.target)}
          onValueChange={(value) =>
            update((current) => ({ ...current, scene: { ...current.scene, target: fromSelectValue(value), last: null } }))
          }
        >
          <SelectTrigger id={`${prefix}-target`} className="w-full min-w-0 max-w-full justify-between">
            <SelectValue placeholder="Select a target" />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value={SCENE_WHOLE}>Whole scene</SelectItem>
            {view.recolorable.map((region) => (
              <SelectItem key={region.id} value={region.id}>{region.label}</SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div className="flex min-w-0 flex-wrap gap-2" role="group" aria-label={`Colors for ${targetLabel}`}>
        {component.swatches.map((swatch) => {
          const selected = view.selectedSwatch === swatch.id;
          return (
            <Button
              key={swatch.id}
              type="button"
              size="xs"
              variant={selected ? "secondary" : "outline"}
              className="h-auto max-w-full whitespace-normal break-words text-left"
              aria-pressed={selected}
              data-scene-swatch={swatch.id}
              onClick={() => update((current) => ({ ...current, scene: applySceneSwatch(component, current.scene, swatch.id) }))}
            >
              <span aria-hidden className="inline-block size-3 shrink-0 rounded-sm border border-border" style={{ backgroundColor: swatch.color }} />
              <span className="min-w-0 break-words">{swatch.label}</span>
              <span className="font-mono text-foreground-subtle">{swatch.color}</span>
            </Button>
          );
        })}
      </div>
      <ul className="grid min-w-0 grid-cols-1 gap-1 text-ui-caption sm:grid-cols-2" aria-label="Current colors">
        {view.recolorable.map((region) => (
          <li key={region.id} className="flex min-w-0 items-center gap-2" data-scene-current={region.id}>
            <span aria-hidden className="inline-block size-3 shrink-0 rounded-sm border border-border" style={{ backgroundColor: view.fills.get(region.id) }} />
            <span className="min-w-0 break-words">
              {component.regions.indexOf(region) + 1}. {region.label}: {view.chosen.get(region.id)?.label ?? "Original"} ({view.fills.get(region.id)})
            </span>
          </li>
        ))}
      </ul>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="min-w-0 break-words text-ui-caption" role="status" aria-live="polite" data-scene-announcement="">
          {view.announcement}
        </p>
        <Button variant="ghost" size="xs" type="button" onClick={() => update((current) => ({ ...current, scene: {} }))}>
          Reset colors
        </Button>
      </div>
    </div>
  );
}

function RegionMarker({ region, fill, number }: { region: SceneRegion; fill: string; number: number }) {
  const bounds = sceneShapeBounds(region.shape);
  const x = Math.max(14, Math.min(ANSWER_SCENE_WIDTH - 14, (bounds.left + bounds.right) / 2));
  const y = Math.max(14, Math.min(ANSWER_SCENE_HEIGHT - 14, (bounds.top + bounds.bottom) / 2));
  return (
    <text x={x} y={y} textAnchor="middle" dominantBaseline="central" className="text-ui-xs" stroke="none" fill={sceneLabelInk(fill)}>
      {number}
    </text>
  );
}
