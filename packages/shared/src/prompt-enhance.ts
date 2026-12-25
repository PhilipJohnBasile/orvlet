/**
 * Prompt Enhance (specs/prompt-enhance-row2646.md): rewriting a short idea into a detailed
 * generation prompt for images, video shots and 3D scenes with a local chat model. Pure: request and
 * result shapes (renderer ↔ Main), the per-kind instructions sent to the model, and the parser for
 * the model's untrusted answer. No I/O, no model call.
 */
import { z } from "zod";

export const PROMPT_ENHANCE_KINDS = ["image", "video", "3d"] as const;
export type PromptEnhanceKind = (typeof PROMPT_ENHANCE_KINDS)[number];

/** The idea Enhance accepts; the rewritten prompt must also fit the smallest consumer (4,000 characters). */
export const PROMPT_ENHANCE_MAX_INPUT_CHARS = 1500;
export const PROMPT_ENHANCE_MAX_OUTPUT_CHARS = 3500;
export const PROMPT_ENHANCE_MAX_LAYOUT_OBJECTS = 8;

export const promptEnhanceRequestSchema = z.discriminatedUnion("action", [
  /** Local chat models the engine lists. Starts the engine. */
  z.object({ action: z.literal("models") }).strict(),
  z
    .object({
      action: z.literal("enhance"),
      kind: z.enum(PROMPT_ENHANCE_KINDS),
      model: z.string().trim().min(1).max(256),
      prompt: z.string().trim().min(1).max(PROMPT_ENHANCE_MAX_INPUT_CHARS),
      /** A scene layout for layout-driven image models; only for `image`. */
      layout: z.boolean().optional(),
    })
    .strict()
    .refine((value) => !value.layout || value.kind === "image", "A scene layout is only available for image prompts."),
]);
export type PromptEnhanceRequest = z.infer<typeof promptEnhanceRequestSchema>;

/** One named box of a scene layout; coordinates are fractions of the canvas, origin top left. */
export interface PromptLayoutObject {
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PromptEnhanceOutcome {
  kind: PromptEnhanceKind;
  model: string;
  original: string;
  enhanced: string;
  layout?: PromptLayoutObject[];
  /** Why a requested layout is absent (the model's layout could not be read). */
  layoutIssue?: string;
  seconds?: number;
}

export type PromptEnhanceResult =
  | { ok: true; action: "models"; models: string[] }
  | ({ ok: true; action: "enhance" } & PromptEnhanceOutcome)
  | { ok: false; message: string };

const KIND_BRIEF: Record<PromptEnhanceKind, string> = {
  image:
    "a text-to-image model. Describe the subject, setting, composition and camera framing, lighting, color palette, medium and style, and level of detail in concrete visual terms.",
  video:
    "a text-to-video model for one short shot. Describe the subject, the action as it unfolds over a few seconds, the camera movement, the setting, lighting, mood and visual style.",
  "3d":
    "a generator that builds a small low-poly scene from boxes, spheres and cylinders. Name each object, its rough size, color and where it sits relative to the others, and the overall arrangement.",
};

/** The messages sent to the local chat model. The user's idea is data inside the user turn. */
export function buildPromptEnhanceMessages(
  kind: PromptEnhanceKind,
  prompt: string,
  layout: boolean,
): { role: "system" | "user"; content: string }[] {
  const common =
    "You rewrite a short idea into one detailed prompt. Keep every fact the idea states and do not contradict it. " +
    "Add only plausible visual detail. Write in English, as plain prose of at most 120 words, with no lists, markdown, quotation marks or commentary.";
  const system = layout
    ? `You write prompts for ${KIND_BRIEF[kind]} ${common} ` +
      'Reply with only a JSON object {"prompt": string, "layout": [{"name": string, "x": number, "y": number, "width": number, "height": number}]}. ' +
      `"layout" has 1 to ${PROMPT_ENHANCE_MAX_LAYOUT_OBJECTS} objects placed on the image; x, y, width and height are fractions from 0 to 1 of the canvas, with x and y the top left corner, and each box stays inside the canvas.`
    : `You write prompts for ${KIND_BRIEF[kind]} ${common} Reply with only the rewritten prompt.`;
  return [
    { role: "system", content: system },
    { role: "user", content: `Idea: ${prompt}` },
  ];
}

function stripWrappers(text: string): string {
  let value = text.replace(/<think>[\s\S]*?<\/think>/giu, "").replace(/<think>[\s\S]*$/iu, "").trim();
  const fenced = /^```[a-z]*\s*\n([\s\S]*?)\n?```$/iu.exec(value);
  if (fenced?.[1] !== undefined) value = fenced[1].trim();
  value = value.replace(/^(?:enhanced\s+|rewritten\s+|detailed\s+)?prompt\s*:\s*/iu, "").trim();
  if (/^(["“”'])[\s\S]*\1$/u.test(value) || /^“[\s\S]*”$/u.test(value)) value = value.slice(1, -1).trim();
  return value.replace(/\s*\n\s*/gu, " ").replace(/\s{2,}/gu, " ").trim();
}

const fraction = z.number().finite().min(0).max(1);
const layoutSchema = z
  .array(
    z
      .object({ name: z.string().trim().min(1).max(60), x: fraction, y: fraction, width: fraction.refine((v) => v > 0), height: fraction.refine((v) => v > 0) })
      .refine((box) => box.x + box.width <= 1.0001 && box.y + box.height <= 1.0001, "A layout box leaves the canvas."),
  )
  .min(1)
  .max(PROMPT_ENHANCE_MAX_LAYOUT_OBJECTS);

function extractJsonObject(text: string): unknown {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

export type PromptEnhanceParse =
  | { ok: true; enhanced: string; layout?: PromptLayoutObject[]; layoutIssue?: string }
  | { ok: false; message: string };

/**
 * Reads the model's untrusted answer. Without a layout request the whole answer is the prompt. With
 * one, the answer should be a JSON object; a prompt that cannot be read as JSON is still used when it
 * is plain text, and the layout is then reported as unreadable — never invented.
 */
export function parsePromptEnhanceAnswer(raw: string, wantLayout: boolean): PromptEnhanceParse {
  const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/giu, "").replace(/<think>[\s\S]*$/iu, "");
  let enhanced = "";
  let layout: PromptLayoutObject[] | undefined;
  let layoutIssue: string | undefined;
  if (wantLayout) {
    const object = extractJsonObject(cleaned);
    const record = object && typeof object === "object" ? (object as Record<string, unknown>) : undefined;
    if (record && typeof record.prompt === "string") {
      enhanced = stripWrappers(record.prompt);
      const parsed = layoutSchema.safeParse(record.layout);
      if (parsed.success) layout = parsed.data;
      else layoutIssue = "The model's scene layout could not be read, so no layout is shown.";
    } else {
      enhanced = record ? "" : stripWrappers(cleaned);
      layoutIssue = "The model did not return a scene layout, so none is shown.";
    }
  } else {
    enhanced = stripWrappers(cleaned);
  }
  if (!enhanced) return { ok: false, message: "The model returned no prompt. Try again or choose another model." };
  if (enhanced.length > PROMPT_ENHANCE_MAX_OUTPUT_CHARS) enhanced = enhanced.slice(0, PROMPT_ENHANCE_MAX_OUTPUT_CHARS).trimEnd();
  return { ok: true, enhanced, ...(layout ? { layout } : {}), ...(layoutIssue ? { layoutIssue } : {}) };
}
