import { z } from "zod";
import { COLOR, ID, MOTION_LIMITS, type MotionDocument, type MotionElement, type MotionScene, SHA256, animationSchema, canonicalMotionJson, coordinate, extent, motionDocumentSchema, motionElementSchema } from "./motionDocument.js";
// ---------------------------------------------------------------------------------------------
// Scoped operations

const opId = ID;
const styleSchema = z
  .object({
    color: COLOR.optional(),
    fill: COLOR.optional(),
    fontSize: z.number().min(8).max(200).optional(),
    opacity: z.number().min(0).max(1).optional(),
    align: z.enum(["left", "center"]).optional(),
    title: z.string().max(80).optional(),
  })
  .strict();

export const motionOperationSchema = z.discriminatedUnion("op", [
  z.object({ op: z.literal("setText"), elementId: opId, text: z.string().max(MOTION_LIMITS.maxTextLength) }).strict(),
  z
    .object({
      op: z.literal("setInput"),
      name: opId,
      value: z.union([z.string().max(200), z.number().finite()]),
    })
    .strict(),
  z
    .object({
      op: z.literal("setChartPoint"),
      elementId: opId,
      label: z.string().min(1).max(40),
      value: z.number().finite().min(-1e9).max(1e9),
    })
    .strict(),
  z.object({ op: z.literal("setElementStyle"), elementId: opId, style: styleSchema }).strict(),
  z
    .object({
      op: z.literal("setElementBox"),
      elementId: opId,
      x: coordinate.optional(),
      y: coordinate.optional(),
      w: extent.optional(),
      h: extent.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal("setSceneDuration"),
      sceneId: opId,
      durationMs: z.number().int().min(MOTION_LIMITS.minSceneMs).max(MOTION_LIMITS.maxSceneMs),
    })
    .strict(),
  z.object({ op: z.literal("addElement"), sceneId: opId, element: motionElementSchema }).strict(),
  z.object({ op: z.literal("removeElement"), elementId: opId }).strict(),
  z
    .object({
      op: z.literal("setAnimations"),
      elementId: opId,
      animations: z.array(animationSchema).max(MOTION_LIMITS.maxAnimations),
    })
    .strict(),
  z
    .object({
      op: z.literal("addAsset"),
      assetId: opId,
      sha256: z.string().regex(SHA256),
      mediaType: z.literal("image/png"),
      bytes: z.number().int().min(1).max(MOTION_LIMITS.assetMaxBytes),
      width: z.number().int().min(1).max(8192),
      height: z.number().int().min(1).max(8192),
    })
    .strict(),
]);
export type MotionOperation = z.infer<typeof motionOperationSchema>;
export const motionOperationsSchema = z.array(motionOperationSchema).min(1).max(MOTION_LIMITS.maxOps);

export type MotionTarget = `element:${string}` | `scene:${string}` | `input:${string}` | `asset:${string}`;

export function motionOperationTargets(op: MotionOperation): MotionTarget[] {
  switch (op.op) {
    case "setText":
    case "setChartPoint":
    case "setElementStyle":
    case "setElementBox":
    case "removeElement":
    case "setAnimations":
      return [`element:${op.elementId}`];
    case "setInput":
      return [`input:${op.name}`];
    case "setSceneDuration":
      return [`scene:${op.sceneId}`];
    case "addElement":
      return [`scene:${op.sceneId}`, `element:${op.element.id}`];
    case "addAsset":
      return [`asset:${op.assetId}`];
  }
}

function findElement(doc: MotionDocument, id: string): { element: MotionElement; scene: MotionScene } | undefined {
  for (const scene of doc.scenes) {
    const element = scene.elements.find((item) => item.id === id);
    if (element) return { element, scene };
  }
  return undefined;
}

/** The current value of one target, as canonical text; `""` when it does not exist. */
export function motionTargetSnapshot(doc: MotionDocument, target: MotionTarget): string {
  const [kind, ...rest] = target.split(":");
  const id = rest.join(":");
  if (kind === "element") {
    const found = findElement(doc, id);
    return found ? canonicalMotionJson({ element: found.element, scene: found.scene.id }) : "";
  }
  if (kind === "scene") {
    const scene = doc.scenes.find((item) => item.id === id);
    return scene ? canonicalMotionJson({ id: scene.id, name: scene.name, durationMs: scene.durationMs }) : "";
  }
  if (kind === "input") return doc.inputs[id] ? canonicalMotionJson(doc.inputs[id]) : "";
  if (kind === "asset") return doc.assets[id] ? canonicalMotionJson(doc.assets[id]) : "";
  return "";
}

/** Targets that differ between the base the author saw and the current head. */
export function motionRebaseConflicts(
  base: MotionDocument,
  head: MotionDocument,
  ops: readonly MotionOperation[],
): MotionTarget[] {
  const conflicts = new Set<MotionTarget>();
  for (const op of ops)
    for (const target of motionOperationTargets(op))
      if (motionTargetSnapshot(base, target) !== motionTargetSnapshot(head, target)) conflicts.add(target);
  return [...conflicts];
}

export class MotionOperationError extends Error {
  readonly target: string;
  constructor(message: string, target: string) {
    super(message);
    this.name = "MotionOperationError";
    this.target = target;
  }
}

export function missing(kind: string, id: string): never {
  throw new MotionOperationError(`${kind} ${id} does not exist in this version.`, `${kind}:${id}`);
}

/** Applies operations to a copy; only the named targets change, and the result is revalidated. */
export function applyMotionOperations(doc: MotionDocument, rawOps: readonly MotionOperation[]): MotionDocument {
  const ops = motionOperationsSchema.parse(rawOps);
  const next: MotionDocument = structuredClone(doc);
  for (const op of ops) {
    switch (op.op) {
      case "setText": {
        const found = findElement(next, op.elementId) ?? missing("element", op.elementId);
        if (found.element.type !== "text")
          throw new MotionOperationError(`Element ${op.elementId} is not text.`, `element:${op.elementId}`);
        found.element.text = op.text;
        break;
      }
      case "setInput": {
        const current = next.inputs[op.name] ?? missing("input", op.name);
        if (current.type === "number") {
          if (typeof op.value !== "number")
            throw new MotionOperationError(`Input ${op.name} is a number.`, `input:${op.name}`);
          current.value = op.value;
        } else {
          if (typeof op.value !== "string")
            throw new MotionOperationError(`Input ${op.name} is text.`, `input:${op.name}`);
          current.value = op.value;
        }
        break;
      }
      case "setChartPoint": {
        const found = findElement(next, op.elementId) ?? missing("element", op.elementId);
        if (found.element.type !== "chart")
          throw new MotionOperationError(`Element ${op.elementId} is not a chart.`, `element:${op.elementId}`);
        const point = found.element.points.find((item) => item.label === op.label);
        if (!point)
          throw new MotionOperationError(`Chart ${op.elementId} has no point ${op.label}.`, `element:${op.elementId}`);
        point.value = op.value;
        delete point.input;
        break;
      }
      case "setElementStyle": {
        const found = findElement(next, op.elementId) ?? missing("element", op.elementId);
        const element = found.element;
        const { color, fill, fontSize, opacity, align, title } = op.style;
        if (opacity !== undefined) element.opacity = opacity;
        if (color !== undefined) {
          if (element.type === "text" || element.type === "chart") element.color = color;
          else throw new MotionOperationError(`Element ${element.id} has no color.`, `element:${element.id}`);
        }
        if (fill !== undefined) {
          if (element.type === "shape") element.fill = fill;
          else throw new MotionOperationError(`Element ${element.id} has no fill.`, `element:${element.id}`);
        }
        if (fontSize !== undefined) {
          if (element.type === "text") element.fontSize = fontSize;
          else throw new MotionOperationError(`Element ${element.id} has no font size.`, `element:${element.id}`);
        }
        if (align !== undefined) {
          if (element.type === "text") element.align = align;
          else throw new MotionOperationError(`Element ${element.id} has no alignment.`, `element:${element.id}`);
        }
        if (title !== undefined) {
          if (element.type === "chart") element.title = title;
          else throw new MotionOperationError(`Element ${element.id} has no title.`, `element:${element.id}`);
        }
        break;
      }
      case "setElementBox": {
        const found = findElement(next, op.elementId) ?? missing("element", op.elementId);
        if (op.x !== undefined) found.element.x = op.x;
        if (op.y !== undefined) found.element.y = op.y;
        if (op.w !== undefined) found.element.w = op.w;
        if (op.h !== undefined) found.element.h = op.h;
        break;
      }
      case "setSceneDuration": {
        const scene = next.scenes.find((item) => item.id === op.sceneId) ?? missing("scene", op.sceneId);
        scene.durationMs = op.durationMs;
        break;
      }
      case "addElement": {
        const scene = next.scenes.find((item) => item.id === op.sceneId) ?? missing("scene", op.sceneId);
        if (findElement(next, op.element.id))
          throw new MotionOperationError(`Element ${op.element.id} already exists.`, `element:${op.element.id}`);
        scene.elements.push(op.element);
        break;
      }
      case "removeElement": {
        const found = findElement(next, op.elementId) ?? missing("element", op.elementId);
        found.scene.elements = found.scene.elements.filter((item) => item.id !== op.elementId);
        break;
      }
      case "setAnimations": {
        const found = findElement(next, op.elementId) ?? missing("element", op.elementId);
        found.element.animations = op.animations;
        break;
      }
      case "addAsset": {
        if (next.assets[op.assetId])
          throw new MotionOperationError(`Asset ${op.assetId} already exists.`, `asset:${op.assetId}`);
        next.assets[op.assetId] = {
          sha256: op.sha256,
          mediaType: op.mediaType,
          bytes: op.bytes,
          width: op.width,
          height: op.height,
        };
        break;
      }
    }
  }
  return motionDocumentSchema.parse(next);
}

