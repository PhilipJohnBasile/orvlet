import { z } from "zod";
import { answerComponentBase, answerId, answerLabel } from "./primitives.js";

export const ANSWER_DIAGRAM_WIDTH = 640;
export const ANSWER_DIAGRAM_HEIGHT = 360;
const coordinate = z.number().finite();
export const diagramShapeSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("rect"), x: coordinate, y: coordinate, width: coordinate.positive(), height: coordinate.positive() }),
  z.strictObject({ kind: z.literal("ellipse"), x: coordinate, y: coordinate, width: coordinate.positive(), height: coordinate.positive() }),
  z.strictObject({ kind: z.literal("line"), x1: coordinate, y1: coordinate, x2: coordinate, y2: coordinate }),
]);
type DiagramShape = z.infer<typeof diagramShapeSchema>;

export function diagramShapeBounds(shape: DiagramShape) {
  return shape.kind === "line"
    ? { left: Math.min(shape.x1, shape.x2), top: Math.min(shape.y1, shape.y2), right: Math.max(shape.x1, shape.x2), bottom: Math.max(shape.y1, shape.y2) }
    : { left: shape.x, top: shape.y, right: shape.x + shape.width, bottom: shape.y + shape.height };
}

export const diagramComponentSchema = z.strictObject({
  ...answerComponentBase,
  type: z.literal("diagram"),
  parts: z.array(z.strictObject({
    id: answerId,
    label: answerLabel,
    description: z.string().max(2_000),
    shape: diagramShapeSchema,
    category: answerLabel.optional(),
    offset: z.strictObject({ x: coordinate.min(-160).max(160), y: coordinate.min(-100).max(100) }).optional(),
  })).min(1).max(24),
  stages: z.array(z.strictObject({
    id: answerId,
    label: answerLabel,
    text: z.string().max(2_000),
    parts: z.array(answerId).min(1).max(24),
    /** Illustration caption for this stage, independent of part descriptions (row 1467). */
    caption: z.string().max(200).optional(),
    /** Study hint shown under the stage explanation; never changes the highlight (row 1467). */
    hint: z.string().max(400).optional(),
  })).min(1).max(12).optional(),
}).superRefine((component, context) => {
  const parts = new Set<string>();
  component.parts.forEach((part, index) => {
    if (parts.has(part.id)) context.addIssue({ code: "custom", path: ["parts", index, "id"], message: "Duplicate part ID." });
    parts.add(part.id);
    const bounds = diagramShapeBounds(part.shape);
    if (part.shape.kind === "line" && bounds.left === bounds.right && bounds.top === bounds.bottom) {
      context.addIssue({ code: "custom", path: ["parts", index, "shape"], message: "A line needs distinct endpoints." });
    }
    for (const offset of [{ x: 0, y: 0 }, part.offset ?? { x: 0, y: 0 }]) {
      if (bounds.left + offset.x < 8 || bounds.right + offset.x > ANSWER_DIAGRAM_WIDTH - 8 ||
          bounds.top + offset.y < 8 || bounds.bottom + offset.y > ANSWER_DIAGRAM_HEIGHT - 8) {
        context.addIssue({ code: "custom", path: ["parts", index, "shape"], message: "Assembled and separated shapes must fit the diagram's 8-unit inset." });
        break;
      }
    }
  });
  const stages = new Set<string>();
  component.stages?.forEach((stage, index) => {
    if (stages.has(stage.id)) context.addIssue({ code: "custom", path: ["stages", index, "id"], message: "Duplicate stage ID." });
    stages.add(stage.id);
    if (new Set(stage.parts).size !== stage.parts.length || stage.parts.some((id) => !parts.has(id))) {
      context.addIssue({ code: "custom", path: ["stages", index, "parts"], message: "Stages must reference existing, distinct parts." });
    }
  });
});

export type DiagramComponent = z.infer<typeof diagramComponentSchema>;
export interface DiagramInteraction {
  selectedPart?: string;
  stage?: string;
  separation?: number;
  category?: string;
}

/** The timeline owns these choices; every projection checks them against its current definition. */
export function answerDiagramState(component: DiagramComponent, state?: DiagramInteraction) {
  const stage = component.stages?.find((entry) => entry.id === state?.stage) ?? component.stages?.[0];
  const selectedPart = component.parts.find((entry) => entry.id === state?.selectedPart) ??
    component.parts.find((entry) => entry.id === stage?.parts[0]) ?? component.parts[0]!;
  const separable = component.parts.some((part) => part.offset && (part.offset.x !== 0 || part.offset.y !== 0));
  const separation = separable && Number.isFinite(state?.separation) ? Math.max(0, Math.min(100, state!.separation!)) : 0;
  const categories = [...new Set(component.parts.flatMap((part) => part.category ? [part.category] : []))];
  const filterable = categories.length >= 2;
  const category = filterable && categories.includes(state?.category ?? "") ? state!.category! : undefined;
  const visibleParts = component.parts.filter((part) => category === undefined || part.category === category);
  return { stage, selectedPart, separation, separable, categories, filterable, category, visibleParts };
}

/**
 * Where the current stage sits in the lesson. An unknown or missing stage ID reads as the first
 * stage, matching answerDiagramState, so Previous/Next and the progress line never show a gap.
 */
export function answerDiagramStagePosition(component: DiagramComponent, current: string | undefined) {
  const stages = component.stages ?? [];
  if (stages.length === 0) return undefined;
  const found = stages.findIndex((entry) => entry.id === current);
  const index = found === -1 ? 0 : found;
  return { index, count: stages.length, first: index === 0, last: index === stages.length - 1 };
}

/** The stage one step forward or back from the current one; clamped at both ends, never wrapping. */
export function answerDiagramAdjacentStage(component: DiagramComponent, current: string | undefined, step: -1 | 1) {
  const position = answerDiagramStagePosition(component, current);
  if (!position) return undefined;
  return component.stages![Math.max(0, Math.min(position.count - 1, position.index + step))]!;
}

export type DiagramStage = NonNullable<DiagramComponent["stages"]>[number];

/** Lesson text for a stage: blank captions and hints render nothing. */
export function answerDiagramStageLesson(stage: DiagramStage) {
  const caption = stage.caption?.trim() ?? "";
  const hint = stage.hint?.trim() ?? "";
  return { caption: caption.length > 0 ? caption : undefined, hint: hint.length > 0 ? hint : undefined };
}

export function answerDiagramPartPosition(part: DiagramComponent["parts"][number], separation: number) {
  const bounds = diagramShapeBounds(part.shape);
  return {
    x: (part.offset?.x ?? 0) * separation / 100,
    y: (part.offset?.y ?? 0) * separation / 100,
    centerX: (bounds.left + bounds.right) / 2,
    centerY: (bounds.top + bounds.bottom) / 2,
  };
}
