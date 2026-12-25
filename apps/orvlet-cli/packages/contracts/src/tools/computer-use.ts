// ============================================================
// Computer Use tools - operate native macOS apps (specs/computer-use.md)
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import {
  COMPUTER_USE_BATCH_MAX_TIMEOUT_MS,
  computerUseBackgroundIssue,
  estimateComputerUseBatchTimeoutMs,
} from "@orvlet/shared";
import type { JsonSchema } from "../model/index.js";
import { lazyJsonSchema, lazyToolJsonSchema, toToolJsonSchema } from "./json-schema.js";

const appField = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .describe('The app to use: its name as shown by computer_use_list_apps (e.g. "TextEdit") or its bundle id.');
const coordinate = z.number().finite().min(-100_000).max(100_000);
const elementIndex = contractInteger()
  .min(0)
  .describe("Index of an element from the latest computer_use_get_app_state of this app.");
const clickModifiers = z
  .array(z.enum(["cmd", "shift", "option", "ctrl"]))
  .min(1)
  .max(4)
  .describe('Modifier keys held during the click, e.g. ["cmd"] to add to a selection or ["shift"] to extend it. Not with background.');

export const ComputerUseListAppsInputSchema = z.object({}).strict();

export const ComputerUseOpenAppInputSchema = z.object({ app: appField }).strict();

export const ComputerUseGetAppStateInputSchema = z
  .object({
    app: appField,
    max_elements: contractInteger()
      .min(20)
      .max(1_500)
      .optional()
      .describe("Maximum number of elements to list (default 400)."),
  })
  .strict();

export const ComputerUseScreenshotInputSchema = z.object({ app: appField }).strict();

/** Screenshot localization only; coordinates never authorize input. */
export const ComputerUseGroundTargetInputSchema = z.object({
  app: appField,
  target: z.string().trim().min(1).max(2_000).describe("One visible control to locate in this app window."),
}).strict();

export const ComputerUseGroundTargetResponseSchema = z.object({
  found: z.boolean(),
  box: z.object({
    x: z.number().finite().min(0).max(1),
    y: z.number().finite().min(0).max(1),
    width: z.number().finite().positive().max(1),
    height: z.number().finite().positive().max(1),
  }).strict().nullable(),
  confidence: z.number().finite().min(0).max(1),
}).strict().refine((value) => value.found ? value.box !== null &&
  value.box.x + value.box.width <= 1 && value.box.y + value.box.height <= 1 : value.box === null,
  { message: "A found target requires a non-empty rectangle wholly inside the image." });
export type ComputerUseGroundTargetInput = z.infer<typeof ComputerUseGroundTargetInputSchema>;
export type ComputerUseGroundTargetResponse = z.infer<typeof ComputerUseGroundTargetResponseSchema>;
export const ComputerUseGroundTargetInputJsonSchema = lazyToolJsonSchema(ComputerUseGroundTargetInputSchema);
export const ComputerUseGroundTargetResponseJsonSchema = lazyToolJsonSchema(ComputerUseGroundTargetResponseSchema);

const NUMBER_BOUND_KEYWORDS = ["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum"] as const;

/**
 * Rewrites a projected response schema into the structured-output subset that local engines
 * compile to a grammar (the Orvlet Engine refuses `oneOf` and bounds on `type: number`). A `oneOf`
 * whose branches have pairwise distinct single types matches exactly the same values as `anyOf`;
 * number bounds move into the description. The tool still validates the parsed result with the
 * full runtime schema, so the bounds and the in-image rule are enforced after inference.
 */
function toModelResponseJsonSchema(schema: JsonSchema): JsonSchema {
  const rewrite = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(rewrite);
    if (!node || typeof node !== "object") return node;
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) result[key] = rewrite(value);
    if (Array.isArray(result.oneOf)) {
      const types = result.oneOf.map((branch) => (branch as { type?: unknown }).type);
      if (types.some((type) => typeof type !== "string") || new Set(types).size !== types.length)
        throw new Error("Only a oneOf with distinct single-type branches can become anyOf.");
      result.anyOf = result.oneOf;
      delete result.oneOf;
    }
    if (result.type === "number") {
      const bounds = NUMBER_BOUND_KEYWORDS.filter((key) => result[key] !== undefined).map((key) => `${key} ${String(result[key])}`);
      for (const key of NUMBER_BOUND_KEYWORDS) delete result[key];
      if (bounds.length > 0)
        result.description = [result.description, `Must satisfy ${bounds.join(", ")}.`].filter(Boolean).join(" ");
    }
    return result;
  };
  return rewrite(schema) as JsonSchema;
}

/** Grounding models answer on a 0-1000 grid of the image (the bbox_2d convention of Qwen-VL-family UI models). */
export const COMPUTER_USE_GROUNDING_MODEL_GRID = 1000;
const gridCoordinate = contractInteger().min(0).max(COMPUTER_USE_GROUNDING_MODEL_GRID);

/**
 * What the grounding model returns: integer corner coordinates on a 0-1000 grid of the image,
 * top-left origin. The tool converts a valid answer to ComputerUseGroundTargetResponseSchema's
 * normalized box and validates it again before reporting screenshot pixels.
 */
export const ComputerUseGroundTargetModelResponseSchema = z.object({
  found: z.boolean().describe("true only when the described control is visible in the image."),
  box: z.object({
    x1: gridCoordinate.describe("Left edge, 0 (image left) to 1000 (image right)."),
    y1: gridCoordinate.describe("Top edge, 0 (image top) to 1000 (image bottom)."),
    x2: gridCoordinate.describe("Right edge, greater than x1."),
    y2: gridCoordinate.describe("Bottom edge, greater than y1."),
  }).strict().nullable().describe("The control's rectangle, or null when it is not found."),
  confidence: z.number().finite().min(0).max(1),
}).strict().refine((value) => value.found ? value.box !== null && value.box.x2 > value.box.x1 && value.box.y2 > value.box.y1 : value.box === null,
  { message: "A found target requires a non-empty rectangle; a missing target has no rectangle." });
export type ComputerUseGroundTargetModelResponse = z.infer<typeof ComputerUseGroundTargetModelResponseSchema>;

/** Converts a validated model answer to the normalized response, or undefined when it is invalid. */
export function normalizeComputerUseGroundTargetModelResponse(
  answer: ComputerUseGroundTargetModelResponse,
): ComputerUseGroundTargetResponse | undefined {
  const grid = COMPUTER_USE_GROUNDING_MODEL_GRID;
  const box = answer.box && {
    x: answer.box.x1 / grid,
    y: answer.box.y1 / grid,
    width: (answer.box.x2 - answer.box.x1) / grid,
    height: (answer.box.y2 - answer.box.y1) / grid,
  };
  const parsed = ComputerUseGroundTargetResponseSchema.safeParse({ found: answer.found, box, confidence: answer.confidence });
  return parsed.success ? parsed.data : undefined;
}

/** The structured-output constraint sent to the grounding model (portable subset of the model answer). */
export const ComputerUseGroundTargetModelResponseJsonSchema = lazyJsonSchema(() =>
  toModelResponseJsonSchema(toToolJsonSchema(ComputerUseGroundTargetModelResponseSchema)),
);

export const ComputerUseClickInputSchema = z
  .object({
    app: appField,
    element_index: elementIndex.optional(),
    x: coordinate.optional().describe("Window x coordinate, used when element_index is omitted."),
    y: coordinate.optional().describe("Window y coordinate, used when element_index is omitted."),
    button: z.enum(["left", "right", "middle"]).optional().describe("Mouse button (default left)."),
    click_count: contractInteger().min(1).max(3).optional().describe("2 for a double click, 3 for a triple click (default 1)."),
    modifiers: clickModifiers.optional(),
    background: z.boolean().optional().describe("true requires an indexed single left AXPress without activation or pointer input; unsupported controls fail."),
  })
  .strict().refine((value) => !computerUseBackgroundIssue({ method: "click", ...value,
    elementIndex: value.element_index, clickCount: value.click_count, modifiers: value.modifiers }),
    { message: "Background clicks require one indexed left click without coordinates." });

export const ComputerUseTypeTextInputSchema = z
  .object({
    app: appField,
    text: z
      .string()
      .min(1)
      .max(10_000)
      .describe("Text to type into the focused control. Line breaks are typed as Return. Background mode inserts only the indexed control's selected range."),
    background: z.boolean().optional().describe("true inserts through AXSelectedText without activation or keyboard input; unsupported fields fail."),
    element_index: elementIndex.optional().describe("Required only for background text insertion, from the latest app state."),
  })
  .strict().refine((value) => !computerUseBackgroundIssue({ method: "typeText", ...value,
    elementIndex: value.element_index }),
    { message: "An explicit element index and background: true are required together for background text insertion." });

export const ComputerUsePressKeyInputSchema = z
  .object({
    app: appField,
    key: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .describe('A key or combo such as "return", "escape", "tab", "down", "cmd+s", "cmd+shift+t".'),
    repeat: contractInteger().min(1).max(50).optional().describe("Press it this many times (default 1), e.g. 5 downs."),
    background: z
      .boolean()
      .optional()
      .describe("true posts a non-Command key to the approved window's process without activating or raising the app; call computer_use_get_app_state for that app first. Command shortcuts and Fn stay foreground only."),
  })
  .strict()
  .refine((value) => !(value.background === true && /(?:^|\+) *(?:cmd|command|meta|super|⌘)/iu.test(value.key)), {
    message: "Background key input cannot hold Command; use the foreground form for shortcuts.",
  });

export const ComputerUseScrollInputSchema = z
  .object({
    app: appField,
    direction: z.enum(["up", "down", "left", "right"]),
    amount: contractInteger().min(1).max(50).optional().describe("Lines to scroll (default 3)."),
    element_index: elementIndex.optional().describe("Element to scroll inside; defaults to the window centre."),
    x: coordinate.optional(),
    y: coordinate.optional(),
    modifiers: clickModifiers.optional().describe('Modifier keys held during the scroll, e.g. ["shift"] to scroll sideways or ["cmd"] to zoom in some apps.'),
  })
  .strict();

export const ComputerUseDragInputSchema = z
  .object({
    app: appField,
    from_x: coordinate,
    from_y: coordinate,
    to_x: coordinate,
    to_y: coordinate,
  })
  .strict();

export const ComputerUseWaitInputSchema = z
  .object({
    seconds: z.number().min(0.1).max(10).describe("Seconds to wait for the app to update (at most 10)."),
  })
  .strict();

export const ComputerUseListDisplaysInputSchema = z.object({}).strict();

export const ComputerUseMoveToDisplayInputSchema = z
  .object({
    app: appField,
    display_id: contractInteger()
      .min(0)
      .describe("Id of a display from computer_use_list_displays."),
  })
  .strict();

export const ComputerUseSetFullScreenInputSchema = z
  .object({
    app: appField,
    full_screen: z.boolean().describe("true enters macOS full screen for the app's front window; false leaves it."),
  })
  .strict();

export const ComputerUseHighlightInputSchema = z
  .object({
    app: appField,
    element_index: contractInteger().min(0).optional().describe("Element to outline, from the latest computer_use_get_app_state."),
    x: coordinate.optional(),
    y: coordinate.optional(),
    width: z.number().positive().max(100_000).optional().describe("Region width in window coordinates (instead of element_index)."),
    height: z.number().positive().max(100_000).optional().describe("Region height in window coordinates."),
    text: z.string().max(280).describe("Short instruction shown next to the outline, for example 'Click Bold'."),
    seconds: z.number().min(2).max(60).optional().describe("How long the outline stays (default 10)."),
    clear: z.boolean().optional().describe("true removes the current outline instead of showing one."),
  })
  .strict();

const menuPathPart = z.string().trim().min(1).max(200);

export const ComputerUseListMenuItemsInputSchema = z
  .object({
    app: appField,
    path: z
      .array(menuPathPart)
      .max(8)
      .optional()
      .describe('Menu to list, e.g. ["File"] or ["Format", "Font"]. Omit to list the top-level menus.'),
  })
  .strict();

const menuSelectionPath = z
  .array(menuPathPart)
  .min(2)
  .max(8)
  .describe('Titles from the menu bar down to the item, e.g. ["File", "Export as PDF…"]. "..." matches "…".');

export const ComputerUseSelectMenuItemInputSchema = z.object({ app: appField, path: menuSelectionPath }).strict();

const regionSize = z.number().finite().positive().max(100_000);

export const ComputerUseZoomInputSchema = z
  .object({
    app: appField,
    x: coordinate.describe("Left edge of the region in window coordinates."),
    y: coordinate.describe("Top edge of the region in window coordinates."),
    width: regionSize.describe("Region width in window coordinates."),
    height: regionSize.describe("Region height in window coordinates."),
  })
  .strict();

const batchClick = z
  .object({
    action: z.literal("click"),
    element_index: elementIndex.optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
    button: z.enum(["left", "right", "middle"]).optional(),
    click_count: contractInteger().min(1).max(3).optional(),
    modifiers: clickModifiers.optional(),
  })
  .strict();
const batchTypeText = z.object({ action: z.literal("type_text"), text: z.string().min(1).max(10_000) }).strict();
const batchPressKey = z.object({ action: z.literal("press_key"), key: z.string().trim().min(1).max(64) }).strict();
const batchScroll = z
  .object({
    action: z.literal("scroll"),
    direction: z.enum(["up", "down", "left", "right"]),
    amount: contractInteger().min(1).max(50).optional(),
    element_index: elementIndex.optional(),
    x: coordinate.optional(),
    y: coordinate.optional(),
  })
  .strict();
const batchDrag = z
  .object({ action: z.literal("drag"), from_x: coordinate, from_y: coordinate, to_x: coordinate, to_y: coordinate })
  .strict();
const batchSelectMenu = z.object({ action: z.literal("select_menu_item"), path: menuSelectionPath }).strict();
const batchWait = z.object({ action: z.literal("wait"), seconds: z.number().min(0.1).max(10) }).strict();

export const ComputerUseBatchActionInputSchema = z.discriminatedUnion("action", [
  batchClick,
  batchTypeText,
  batchPressKey,
  batchScroll,
  batchDrag,
  batchSelectMenu,
  batchWait,
]);
export type ComputerUseBatchActionInput = z.infer<typeof ComputerUseBatchActionInputSchema>;

export const ComputerUseBatchInputSchema = z
  .object({
    app: appField,
    actions: z
      .array(ComputerUseBatchActionInputSchema)
      .min(1)
      .max(20)
      .describe(
        "1 to 20 actions run in order on this app; the estimated sequence must fit within the 230-second batch limit and stops at the first action that fails.",
      ),
  })
  .strict()
  .superRefine((input, context) => {
    if (estimateComputerUseBatchTimeoutMs(input.actions) > COMPUTER_USE_BATCH_MAX_TIMEOUT_MS) {
      context.addIssue({
        code: "custom",
        path: ["actions"],
        message: `The estimated batch exceeds the ${COMPUTER_USE_BATCH_MAX_TIMEOUT_MS / 1_000}-second limit. Shorten the sequence before asking for approval.`,
      });
    }
  });

export const ComputerUseClipboardReadInputSchema = z
  .object({
    max_chars: contractInteger()
      .min(1)
      .max(100_000)
      .optional()
      .describe("Maximum characters to return (default 20000)."),
  })
  .strict();

export const ComputerUseClipboardWriteInputSchema = z
  .object({
    text: z.string().max(100_000).describe("Plain text to put on the clipboard, replacing what is there."),
  })
  .strict();

export type ComputerUseClickInput = z.infer<typeof ComputerUseClickInputSchema>;
export type ComputerUseScrollInput = z.infer<typeof ComputerUseScrollInputSchema>;
export type ComputerUseDragInput = z.infer<typeof ComputerUseDragInputSchema>;

export const ComputerUseListAppsInputJsonSchema = lazyToolJsonSchema(ComputerUseListAppsInputSchema);
export const ComputerUseOpenAppInputJsonSchema = lazyToolJsonSchema(ComputerUseOpenAppInputSchema);
export const ComputerUseGetAppStateInputJsonSchema = lazyToolJsonSchema(ComputerUseGetAppStateInputSchema);
export const ComputerUseScreenshotInputJsonSchema = lazyToolJsonSchema(ComputerUseScreenshotInputSchema);
export const ComputerUseClickInputJsonSchema = lazyToolJsonSchema(ComputerUseClickInputSchema);
export const ComputerUseTypeTextInputJsonSchema = lazyToolJsonSchema(ComputerUseTypeTextInputSchema);
export const ComputerUsePressKeyInputJsonSchema = lazyToolJsonSchema(ComputerUsePressKeyInputSchema);
export const ComputerUseScrollInputJsonSchema = lazyToolJsonSchema(ComputerUseScrollInputSchema);
export const ComputerUseDragInputJsonSchema = lazyToolJsonSchema(ComputerUseDragInputSchema);
export const ComputerUseWaitInputJsonSchema = lazyToolJsonSchema(ComputerUseWaitInputSchema);
export const ComputerUseListDisplaysInputJsonSchema = lazyToolJsonSchema(ComputerUseListDisplaysInputSchema);
export const ComputerUseMoveToDisplayInputJsonSchema = lazyToolJsonSchema(ComputerUseMoveToDisplayInputSchema);
export const ComputerUseSetFullScreenInputJsonSchema = lazyToolJsonSchema(ComputerUseSetFullScreenInputSchema);
export const ComputerUseHighlightInputJsonSchema = lazyToolJsonSchema(ComputerUseHighlightInputSchema);
export const ComputerUseListMenuItemsInputJsonSchema = lazyToolJsonSchema(ComputerUseListMenuItemsInputSchema);
export const ComputerUseSelectMenuItemInputJsonSchema = lazyToolJsonSchema(ComputerUseSelectMenuItemInputSchema);
export const ComputerUseZoomInputJsonSchema = lazyToolJsonSchema(ComputerUseZoomInputSchema);
export const ComputerUseBatchInputJsonSchema = lazyToolJsonSchema(ComputerUseBatchInputSchema);
export const ComputerUseClipboardReadInputJsonSchema = lazyToolJsonSchema(ComputerUseClipboardReadInputSchema);
export const ComputerUseClipboardWriteInputJsonSchema = lazyToolJsonSchema(ComputerUseClipboardWriteInputSchema);

/** Output of every Computer Use tool: a text summary plus an optional window screenshot. */
/**
 * What changed around a background accessibility action (row 1389, specs/computer-use.md
 * "Explicit background accessibility input"). The helper reads the frontmost app, pointer,
 * pasteboard change count and the target's termination before and after the action; the values
 * cross the helper, Main and Host process boundaries, so they are validated before they are shown.
 */
export const ComputerUseBackgroundObservationSchema = z.object({
  frontmostAppBefore: z.string().max(256).nullable().optional(),
  frontmostAppAfter: z.string().max(256).nullable().optional(),
  frontmostChanged: z.boolean(),
  targetBecameFrontmost: z.boolean(),
  pointerMoved: z.boolean(),
  clipboardChanged: z.boolean(),
  targetTerminated: z.boolean(),
});
export type ComputerUseBackgroundObservation = z.infer<typeof ComputerUseBackgroundObservationSchema>;

export const ComputerUseOutputSchema = z
  .object({
    text: z.string(),
    app: z.string().optional(),
    screenshot: z
      .object({ mimeType: z.string(), data: z.string(), width: z.number(), height: z.number() })
      .optional(),
    result: z.unknown().optional(),
  })
  .strict();
export type ComputerUseOutput = z.infer<typeof ComputerUseOutputSchema>;
export const ComputerUseOutputJsonSchema = lazyToolJsonSchema(ComputerUseOutputSchema);
