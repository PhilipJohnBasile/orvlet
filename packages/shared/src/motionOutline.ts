import { z } from "zod";
import { COLOR, MOTION_LIMITS, motionDocumentSchema, type MotionAnimation, type MotionDocument, type MotionElement } from "./motionDocument.js";

/**
 * A model-authored explainer outline (specs/editable-motion.md, "Agent tools"): titled scenes of a
 * heading, a short text and an optional chart, laid out by a deterministic builder into a
 * validated motion document. Pure: the same outline always yields the same document, so a
 * repeated tool call with the same request id cannot produce a different animation.
 */
const outlinePointSchema = z
  .object({ label: z.string().trim().min(1).max(40), value: z.number().finite().min(-1e9).max(1e9) })
  .strict();

export const motionOutlineSceneSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    durationMs: z.number().int().min(1_000).max(20_000).optional(),
    heading: z.string().trim().max(120).optional(),
    text: z.string().trim().max(MOTION_LIMITS.maxTextLength).optional(),
    chart: z
      .object({
        type: z.enum(["bar", "line"]).optional(),
        title: z.string().trim().max(80).optional(),
        points: z.array(outlinePointSchema).min(1).max(MOTION_LIMITS.maxChartPoints),
      })
      .strict()
      .optional(),
  })
  .strict()
  .refine((scene) => Boolean(scene.heading || scene.text || scene.chart), "A scene needs a heading, a text or a chart.");

export const motionOutlineSchema = z
  .object({
    title: z.string().trim().min(1).max(120),
    scenes: z.array(motionOutlineSceneSchema).min(1).max(12),
    width: z.number().int().min(MOTION_LIMITS.minWidth).max(MOTION_LIMITS.maxWidth).optional(),
    height: z.number().int().min(MOTION_LIMITS.minHeight).max(MOTION_LIMITS.maxHeight).optional(),
    fps: z.union([z.literal(10), z.literal(12), z.literal(15), z.literal(24), z.literal(25), z.literal(30)]).optional(),
    background: COLOR.optional(),
  })
  .strict();
export type MotionOutline = z.infer<typeof motionOutlineSchema>;

const DEFAULT_SCENE_MS = 3_000;
const fadeIn = (endMs: number): MotionAnimation => ({ property: "opacity", startMs: 0, endMs, from: 0, to: 1, easing: "linear" });

/** Builds the document; ids are `scene-N`, `sN-heading`, `sN-text` and `sN-chart`. */
export function motionFromOutline(raw: unknown): MotionDocument {
  const outline = motionOutlineSchema.parse(raw);
  const width = outline.width ?? 640;
  const height = outline.height ?? 360;
  const margin = Math.round(width * 0.04);
  const inner = width - margin * 2;
  const scenes = outline.scenes.map((scene, index) => {
    const n = index + 1;
    const durationMs = scene.durationMs ?? DEFAULT_SCENE_MS;
    const elements: MotionElement[] = [];
    let y = margin;
    if (scene.heading) {
      elements.push({
        id: `s${n}-heading`, type: "text", x: margin, y, w: inner, h: 44, opacity: 1,
        text: scene.heading, fontSize: 28, color: "#111111", align: "left",
        animations: [fadeIn(Math.min(600, durationMs - 1))],
      });
      y += 56;
    }
    if (scene.text) {
      const alone = !scene.chart;
      const h = alone ? Math.max(48, height - y - margin) : 36;
      elements.push({
        id: `s${n}-text`, type: "text", x: margin, y, w: inner, h, opacity: 1,
        text: scene.text, fontSize: alone ? 22 : 18, color: "#333333", align: "left",
        // Reveals left to right over the first half of the scene.
        animations: [{ property: "progress", startMs: 0, endMs: Math.max(1, Math.round(durationMs / 2)), from: 0, to: 1, easing: "linear" }],
      });
      y += h + 12;
    }
    if (scene.chart) {
      elements.push({
        id: `s${n}-chart`, type: "chart", x: margin, y, w: inner, h: Math.max(32, height - y - margin), opacity: 1,
        chartType: scene.chart.type ?? "bar",
        ...(scene.chart.title ? { title: scene.chart.title } : {}),
        points: scene.chart.points.map((point) => ({ label: point.label, value: point.value })),
        color: "#2f6fed", textColor: "#222222",
        animations: [{ property: "progress", startMs: Math.min(300, durationMs - 2), endMs: Math.max(Math.min(300, durationMs - 2) + 1, Math.round(durationMs * 0.75)), from: 0, to: 1, easing: "easeInOut" }],
      });
    }
    return { id: `scene-${n}`, name: scene.name, durationMs, elements };
  });
  return motionDocumentSchema.parse({
    schema: 1,
    title: outline.title,
    width,
    height,
    fps: outline.fps ?? 15,
    background: outline.background ?? "#ffffff",
    inputs: {},
    assets: {},
    scenes,
    audio: null,
  });
}
