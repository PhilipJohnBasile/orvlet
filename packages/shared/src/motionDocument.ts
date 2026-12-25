import { z } from "zod";

/**
 * Editable motion documents (specs/editable-motion.md): the document schema, scoped edit
 * operations, three-way rebase check, pure frame evaluation, chart geometry and the playback
 * state machine. Pure: no I/O, no clock, no randomness, so every process can import it and
 * preview and export agree by construction.
 */

export const MOTION_LIMITS = {
  maxScenes: 32,
  maxElementsPerScene: 64,
  minSceneMs: 100,
  maxSceneMs: 60_000,
  maxDurationMs: 120_000,
  maxFrames: 3_600,
  maxWidth: 1280,
  maxHeight: 720,
  minWidth: 64,
  minHeight: 64,
  maxAnimations: 8,
  maxChartPoints: 24,
  maxTextLength: 500,
  maxInputs: 64,
  maxAssets: 16,
  assetMaxBytes: 4 * 1024 * 1024,
  maxOps: 64,
  documentMaxBytes: 1024 * 1024,
} as const;

export const MOTION_FPS = [10, 12, 15, 24, 25, 30] as const;
export const MOTION_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
export const MOTION_COLOR_PATTERN = /^#(?:[a-fA-F0-9]{6})$/;
export const SHA256 = /^[a-f0-9]{64}$/;
export const ID = z.string().regex(MOTION_ID_PATTERN);
export const COLOR = z.string().regex(MOTION_COLOR_PATTERN);
export const coordinate = z.number().finite().min(-10_000).max(10_000);
export const extent = z.number().finite().min(1).max(10_000);

export const animationSchema = z
  .object({
    property: z.enum(["opacity", "x", "y", "scale", "progress"]),
    startMs: z.number().int().min(0).max(MOTION_LIMITS.maxSceneMs),
    endMs: z.number().int().min(0).max(MOTION_LIMITS.maxSceneMs),
    from: z.number().finite().min(-10_000).max(10_000),
    to: z.number().finite().min(-10_000).max(10_000),
    easing: z.enum(["linear", "easeInOut"]).default("linear"),
  })
  .strict()
  .refine((animation) => animation.endMs > animation.startMs, "An animation must end after it starts.");
export type MotionAnimation = z.infer<typeof animationSchema>;

const elementBase = {
  id: ID,
  x: coordinate,
  y: coordinate,
  w: extent,
  h: extent,
  opacity: z.number().min(0).max(1).default(1),
  fromMs: z.number().int().min(0).max(MOTION_LIMITS.maxSceneMs).optional(),
  toMs: z.number().int().min(0).max(MOTION_LIMITS.maxSceneMs).optional(),
  animations: z.array(animationSchema).max(MOTION_LIMITS.maxAnimations).default([]),
};

const chartPointSchema = z
  .object({
    label: z.string().min(1).max(40),
    value: z.number().finite().min(-1e9).max(1e9),
    input: ID.optional(),
  })
  .strict();

export const motionElementSchema = z.discriminatedUnion("type", [
  z
    .object({
      ...elementBase,
      type: z.literal("text"),
      text: z.string().max(MOTION_LIMITS.maxTextLength),
      fontSize: z.number().min(8).max(200),
      color: COLOR,
      align: z.enum(["left", "center"]).default("left"),
    })
    .strict(),
  z
    .object({
      ...elementBase,
      type: z.literal("shape"),
      shape: z.enum(["rect", "ellipse"]),
      fill: COLOR,
    })
    .strict(),
  z
    .object({
      ...elementBase,
      type: z.literal("chart"),
      chartType: z.enum(["bar", "line"]),
      title: z.string().max(80).optional(),
      points: z.array(chartPointSchema).min(1).max(MOTION_LIMITS.maxChartPoints),
      color: COLOR,
      textColor: COLOR.default("#222222"),
    })
    .strict(),
  z.object({ ...elementBase, type: z.literal("image"), assetId: ID }).strict(),
]);
export type MotionElement = z.infer<typeof motionElementSchema>;

const sceneSchema = z
  .object({
    id: ID,
    name: z.string().min(1).max(80),
    durationMs: z.number().int().min(MOTION_LIMITS.minSceneMs).max(MOTION_LIMITS.maxSceneMs),
    elements: z.array(motionElementSchema).max(MOTION_LIMITS.maxElementsPerScene),
  })
  .strict();
export type MotionScene = z.infer<typeof sceneSchema>;

const inputSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), value: z.string().max(200) }).strict(),
  z.object({ type: z.literal("number"), value: z.number().finite().min(-1e12).max(1e12) }).strict(),
]);
const assetSchema = z
  .object({
    sha256: z.string().regex(SHA256),
    mediaType: z.literal("image/png"),
    bytes: z.number().int().min(1).max(MOTION_LIMITS.assetMaxBytes),
    width: z.number().int().min(1).max(8192),
    height: z.number().int().min(1).max(8192),
  })
  .strict();
const sourceSchema = z
  .object({
    kind: z.literal("chart-snapshot"),
    chartId: z.string().min(1).max(128),
    sourceHash: z.string().regex(SHA256),
    queryHash: z.string().regex(SHA256),
    resultHash: z.string().regex(SHA256),
  })
  .strict();

export const TOKEN = /\{\{([A-Za-z0-9_-]{1,64})\}\}/g;

export const motionDocumentSchema = z
  .object({
    schema: z.literal(1),
    title: z.string().min(1).max(120),
    width: z.number().int().min(MOTION_LIMITS.minWidth).max(MOTION_LIMITS.maxWidth),
    height: z.number().int().min(MOTION_LIMITS.minHeight).max(MOTION_LIMITS.maxHeight),
    fps: z.union([z.literal(10), z.literal(12), z.literal(15), z.literal(24), z.literal(25), z.literal(30)]),
    background: COLOR,
    inputs: z.record(ID, inputSchema),
    assets: z.record(ID, assetSchema),
    scenes: z.array(sceneSchema).min(1).max(MOTION_LIMITS.maxScenes),
    source: sourceSchema.optional(),
    audio: z.null(),
  })
  .strict()
  .superRefine((doc, ctx) => {
    const fail = (message: string) => ctx.addIssue({ code: "custom", message });
    if (doc.width % 2 !== 0 || doc.height % 2 !== 0) fail("Width and height must be even.");
    if (Object.keys(doc.inputs).length > MOTION_LIMITS.maxInputs) fail("Too many inputs.");
    if (Object.keys(doc.assets).length > MOTION_LIMITS.maxAssets) fail("Too many assets.");
    const sceneIds = new Set<string>();
    const elementIds = new Set<string>();
    let total = 0;
    for (const scene of doc.scenes) {
      if (sceneIds.has(scene.id)) fail(`Duplicate scene id ${scene.id}.`);
      sceneIds.add(scene.id);
      total += scene.durationMs;
      for (const element of scene.elements) {
        if (elementIds.has(element.id)) fail(`Duplicate element id ${element.id}.`);
        elementIds.add(element.id);
        if (element.fromMs !== undefined && element.toMs !== undefined && element.toMs <= element.fromMs)
          fail(`Element ${element.id} ends before it starts.`);
        if (element.type === "image" && !doc.assets[element.assetId])
          fail(`Element ${element.id} uses a missing asset.`);
        if (element.type === "text")
          for (const match of element.text.matchAll(TOKEN))
            if (!doc.inputs[match[1]!]) fail(`Element ${element.id} uses undefined input ${match[1]}.`);
        if (element.type === "chart")
          for (const point of element.points) {
            if (point.input === undefined) continue;
            const input = doc.inputs[point.input];
            if (!input || input.type !== "number") fail(`Chart ${element.id} binds a missing numeric input.`);
          }
      }
    }
    if (total > MOTION_LIMITS.maxDurationMs) fail("The animation is longer than 120 seconds.");
    if (Math.ceil((total * doc.fps) / 1000) > MOTION_LIMITS.maxFrames) fail("Too many frames.");
  });
export type MotionDocument = z.infer<typeof motionDocumentSchema>;

export function parseMotionDocument(value: unknown): MotionDocument {
  const text = typeof value === "string" ? value : JSON.stringify(value);
  if (new TextEncoder().encode(text).length > MOTION_LIMITS.documentMaxBytes)
    throw new Error("The motion document is too large.");
  return motionDocumentSchema.parse(typeof value === "string" ? JSON.parse(value) : value);
}

/** Stable text: object keys sorted recursively. The version hash is sha-256 of this. */
export function canonicalMotionJson(value: unknown): string {
  const sort = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(sort);
    if (input && typeof input === "object")
      return Object.fromEntries(
        Object.keys(input as Record<string, unknown>)
          .sort()
          .filter((key) => (input as Record<string, unknown>)[key] !== undefined)
          .map((key) => [key, sort((input as Record<string, unknown>)[key])]),
      );
    return input;
  };
  return JSON.stringify(sort(value));
}

