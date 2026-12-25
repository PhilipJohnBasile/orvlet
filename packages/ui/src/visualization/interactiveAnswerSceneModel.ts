import { z } from "zod";
import { answerComponentBase, answerId, answerLabel } from "./interactiveAnswerPrimitives.js";

// Live scene previews (specs/intelligent-answers.md, "Scene previews with color swatches", row 1468):
// a bounded, illustrative scene of named regions drawn from data, recolored locally by choosing a
// swatch for one region or for the whole scene. Not a rendering, AR or physical-color guarantee.

export const ANSWER_SCENE_WIDTH = 640;
export const ANSWER_SCENE_HEIGHT = 360;
const INSET = 8;
const hex = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/u, "Colors are #RRGGBB hex values.")
  .transform((value) => value.toUpperCase());
const coordinate = z.number().finite();
const point = z.tuple([coordinate, coordinate]);
const shapeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rect"), x: coordinate, y: coordinate, width: coordinate.positive(), height: coordinate.positive() }),
  z.strictObject({ kind: z.literal("ellipse"), x: coordinate, y: coordinate, width: coordinate.positive(), height: coordinate.positive() }),
  z.strictObject({ kind: z.literal("polygon"), points: z.array(point).min(3).max(12) }),
]);
type SceneShape = z.infer<typeof shapeSchema>;

export function sceneShapeBounds(shape: SceneShape) {
  if (shape.kind === "polygon") {
    const xs = shape.points.map(([x]) => x);
    const ys = shape.points.map(([, y]) => y);
    return { left: Math.min(...xs), top: Math.min(...ys), right: Math.max(...xs), bottom: Math.max(...ys) };
  }
  return { left: shape.x, top: shape.y, right: shape.x + shape.width, bottom: shape.y + shape.height };
}

export const sceneComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("scene"),
    /** Drawn in order, so later regions sit on top. */
    regions: z
      .array(
        z.strictObject({
          id: answerId,
          label: answerLabel,
          shape: shapeSchema,
          color: hex,
          /** A fixed region keeps its color: it is never a target and the whole scene leaves it alone. */
          fixed: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(24),
    swatches: z
      .array(z.strictObject({ id: answerId, label: answerLabel, color: hex }))
      .min(2)
      .max(16),
  })
  .superRefine((component, context) => {
    const ids = new Set<string>();
    component.regions.forEach((region, index) => {
      if (ids.has(region.id)) context.addIssue({ code: "custom", path: ["regions", index, "id"], message: "Duplicate region ID." });
      ids.add(region.id);
      const bounds = sceneShapeBounds(region.shape);
      if (bounds.left < INSET || bounds.top < INSET || bounds.right > ANSWER_SCENE_WIDTH - INSET || bounds.bottom > ANSWER_SCENE_HEIGHT - INSET)
        context.addIssue({ code: "custom", path: ["regions", index, "shape"], message: "Shapes must fit the scene's 8-unit inset." });
      if (region.shape.kind === "polygon" && (bounds.left === bounds.right || bounds.top === bounds.bottom))
        context.addIssue({ code: "custom", path: ["regions", index, "shape"], message: "A polygon needs an area." });
    });
    if (component.regions.every((region) => region.fixed))
      context.addIssue({ code: "custom", path: ["regions"], message: "At least one region must be recolorable." });
    const swatches = new Set<string>();
    component.swatches.forEach((swatch, index) => {
      if (swatches.has(swatch.id)) context.addIssue({ code: "custom", path: ["swatches", index, "id"], message: "Duplicate swatch ID." });
      swatches.add(swatch.id);
    });
  });

export type SceneComponent = z.infer<typeof sceneComponentSchema>;
export type SceneRegion = SceneComponent["regions"][number];
export const SCENE_WHOLE = "*";

export interface SceneInteraction {
  /** A recolorable region ID, or `*` for the whole scene. */
  target?: string;
  /** Chosen swatch ID per region. */
  colors?: Record<string, string>;
  /** The last change, for the spoken confirmation. */
  last?: { target: string; swatch: string } | null;
}

/**
 * The validated view of the stored choices: unknown regions, fixed regions and unknown swatches are
 * ignored, so a stale or edited entry can never color a part the record does not allow.
 */
export function answerSceneState(component: SceneComponent, state?: SceneInteraction) {
  const recolorable = component.regions.filter((region) => !region.fixed);
  const swatchById = new Map(component.swatches.map((swatch) => [swatch.id, swatch]));
  const target =
    state?.target === SCENE_WHOLE || recolorable.some((region) => region.id === state?.target)
      ? state!.target!
      : SCENE_WHOLE;
  const chosen = new Map<string, SceneComponent["swatches"][number]>();
  for (const region of recolorable) {
    const swatch = swatchById.get(state?.colors?.[region.id] ?? "");
    if (swatch) chosen.set(region.id, swatch);
  }
  const fills = new Map(component.regions.map((region) => [region.id, chosen.get(region.id)?.color ?? region.color]));
  const lastSwatch = state?.last ? swatchById.get(state.last.swatch) : undefined;
  const lastTarget =
    state?.last?.target === SCENE_WHOLE ? "Whole scene" : recolorable.find((region) => region.id === state?.last?.target)?.label;
  const announcement = lastSwatch && lastTarget ? `${lastTarget}: ${lastSwatch.label} (${lastSwatch.color})` : "";
  // The swatch shown as selected is the one every targeted region currently has, if they agree.
  const targeted = target === SCENE_WHOLE ? recolorable : recolorable.filter((region) => region.id === target);
  const first = chosen.get(targeted[0]!.id)?.id;
  const selectedSwatch = first && targeted.every((region) => chosen.get(region.id)?.id === first) ? first : null;
  return { target, recolorable, chosen, fills, announcement, selectedSwatch };
}

/** Applies a swatch to the current target: one region, or every recolorable region. */
export function applySceneSwatch(component: SceneComponent, state: SceneInteraction | undefined, swatchId: string): SceneInteraction {
  const view = answerSceneState(component, state);
  if (!component.swatches.some((swatch) => swatch.id === swatchId)) return state ?? {};
  const colors: Record<string, string> = Object.fromEntries([...view.chosen].map(([region, swatch]) => [region, swatch.id]));
  const regions = view.target === SCENE_WHOLE ? view.recolorable.map((region) => region.id) : [view.target];
  for (const region of regions) colors[region] = swatchId;
  return { target: view.target, colors, last: { target: view.target, swatch: swatchId } };
}

/** Readable text on a fill: dark text on light colors, light text on dark ones. */
export function sceneLabelInk(color: string) {
  const channel = (offset: number) => {
    const value = Number.parseInt(color.slice(offset, offset + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
  };
  const luminance = 0.2126 * channel(1) + 0.7152 * channel(3) + 0.0722 * channel(5);
  return luminance > 0.179 ? "#111111" : "#FFFFFF";
}
