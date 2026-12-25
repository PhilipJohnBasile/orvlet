import { z } from "zod";
import { answerComponentBase, answerId, answerLabel } from "./interactiveAnswerPrimitives.js";

// Image-rich answer boards (specs/intelligent-answers.md, "Image boards with combined filters",
// row 1469): attributed images with their own captions in a gallery, mosaic or comparison grid,
// narrowed locally by every filter at once. Images resolve only through the Markdown image route
// (workspace preview, assistant artifacts, or remote hosts after an explicit approval).

const IMAGE_PATH = /\.(?:png|jpe?g|gif|webp|avif|bmp)$/iu;
const DATA_IMAGE = /^data:image\/(?:png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+={0,2}$/u;
const SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/u;

/**
 * A path that could name a file outside the workspace: absolute (`/`, `\`, a drive letter), home
 * relative (`~`) or climbing out with a `..` segment. The board shows a placeholder for it and never
 * asks for the file.
 */
function outsideWorkspacePath(src: string): boolean {
  return /^(?:[/\\~]|[a-zA-Z]:)/u.test(src) || src.split(/[/\\]/u).includes("..");
}

/**
 * What kind of source an image reference is, or null when the board refuses it. "outside" is a
 * path outside the workspace: the record is kept, but that image is never read.
 */
export function answerBoardImageSourceKind(src: string): "artifact" | "remote" | "embedded" | "workspace" | "outside" | null {
  if (/[\s\p{Cc}]/u.test(src)) return null;
  if (src.startsWith("orvlet-artifact://")) return src.length > 18 ? "artifact" : null;
  if (/^https?:\/\//iu.test(src)) {
    try {
      return new URL(src).host ? "remote" : null;
    } catch {
      return null;
    }
  }
  if (DATA_IMAGE.test(src)) return "embedded";
  if (src.startsWith("//") || (SCHEME.test(src) && !/^[a-zA-Z]:[/\\]/u.test(src))) return null;
  if (!IMAGE_PATH.test(src)) return null;
  return outsideWorkspacePath(src) ? "outside" : "workspace";
}

const hex = z
  .string()
  .regex(/^#[0-9a-fA-F]{6}$/u, "Colors are #RRGGBB hex values.")
  .transform((value) => value.toUpperCase());
const optionSchema = z.strictObject({ label: answerLabel, color: hex.optional() });

export const boardComponentSchema = z
  .strictObject({
    ...answerComponentBase,
    type: z.literal("board"),
    layout: z.enum(["gallery", "mosaic", "comparison"]).optional(),
    /** Each filter narrows the board; all chosen filters apply together. */
    filters: z
      .array(z.strictObject({ id: answerId, label: answerLabel, options: z.array(optionSchema).min(2).max(12) }))
      .max(3)
      .optional(),
    items: z
      .array(
        z.strictObject({
          id: answerId,
          title: answerLabel,
          caption: z.string().trim().min(1).max(500),
          image: z.strictObject({
            src: z.string().min(1).max(48 * 1024),
            alt: z.string().trim().min(1).max(300),
          }),
          /** Plain-text provenance: who made the image and where it comes from. */
          credit: z.string().trim().min(1).max(200),
          /** Option labels per filter ID; an item may match several options of one filter. */
          tags: z.record(z.string(), z.union([answerLabel, z.array(answerLabel).min(1).max(12)])).optional(),
        }),
      )
      .min(1)
      .max(24),
  })
  .superRefine((component, context) => {
    const filters = new Map<string, Set<string>>();
    component.filters?.forEach((filter, index) => {
      if (filters.has(filter.id)) context.addIssue({ code: "custom", path: ["filters", index, "id"], message: "Duplicate filter ID." });
      const labels = new Set(filter.options.map((option) => option.label));
      if (labels.size !== filter.options.length)
        context.addIssue({ code: "custom", path: ["filters", index, "options"], message: "Duplicate option label." });
      if (labels.has("All")) context.addIssue({ code: "custom", path: ["filters", index, "options"], message: "\"All\" is reserved." });
      filters.set(filter.id, labels);
    });
    const items = new Set<string>();
    component.items.forEach((item, index) => {
      if (items.has(item.id)) context.addIssue({ code: "custom", path: ["items", index, "id"], message: "Duplicate item ID." });
      items.add(item.id);
      if (!answerBoardImageSourceKind(item.image.src))
        context.addIssue({
          code: "custom",
          path: ["items", index, "image", "src"],
          message: "Use a workspace image path, an orvlet-artifact image, an http(s) URL or an embedded PNG/JPEG/GIF/WebP.",
        });
      for (const [filter, value] of Object.entries(item.tags ?? {})) {
        const options = filters.get(filter);
        const values = Array.isArray(value) ? value : [value];
        if (!options || values.some((entry) => !options.has(entry)))
          context.addIssue({ code: "custom", path: ["items", index, "tags", filter], message: "Tags name a filter and its options." });
      }
    });
  });

export type BoardComponent = z.infer<typeof boardComponentSchema>;
export type BoardItem = BoardComponent["items"][number];
/** Chosen option label per filter ID; a missing or unknown choice is All. */
export type BoardInteraction = { filters?: Record<string, string> };

export function itemBoardTags(item: BoardItem, filter: string): string[] {
  const value = item.tags?.[filter];
  return value === undefined ? [] : Array.isArray(value) ? value : [value];
}

/** The validated choices and the items they leave, in record order. */
export function answerBoardState(component: BoardComponent, state?: BoardInteraction) {
  const chosen: Record<string, string> = {};
  for (const filter of component.filters ?? []) {
    const value = state?.filters?.[filter.id];
    if (value && filter.options.some((option) => option.label === value)) chosen[filter.id] = value;
  }
  const visible = component.items.filter((item) =>
    Object.entries(chosen).every(([filter, value]) => itemBoardTags(item, filter).includes(value)),
  );
  return { chosen, visible, filtered: Object.keys(chosen).length > 0 };
}
