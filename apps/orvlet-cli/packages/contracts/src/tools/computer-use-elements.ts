// ============================================================
// Computer Use tools for finding controls and on-screen text, element actions and hover
// (specs/computer-use.md, "Finding controls" and "Element actions")
// ============================================================

import { z } from "zod";
import {
  COMPUTER_USE_MAX_FIND_RESULTS,
  COMPUTER_USE_MAX_SET_VALUE_CHARS,
  COMPUTER_USE_PERFORMABLE_ACTIONS,
} from "@orvlet/shared";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";

const appField = z
  .string()
  .trim()
  .min(1)
  .max(256)
  .describe('The app to use: its name as shown by computer_use_list_apps (e.g. "TextEdit") or its bundle id.');
const coordinate = z.number().finite().min(-100_000).max(100_000);
const elementIndex = contractInteger()
  .min(0)
  .describe("Index of an element from the latest computer_use_get_app_state or computer_use_find_elements of this app.");
const maxResults = contractInteger().min(1).max(COMPUTER_USE_MAX_FIND_RESULTS).optional();

export const ComputerUseFindElementsInputSchema = z
  .object({
    app: appField,
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Text to look for in titles, values, descriptions and identifiers (case and accents ignored; every word must occur)."),
    role: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .optional()
      .describe('Only elements of this role, e.g. "button", "text field", "checkbox", "AXMenuItem".'),
    max_results: maxResults.describe("Maximum matches to return (default 30)."),
  })
  .strict()
  .refine((value) => value.query !== undefined || value.role !== undefined, {
    message: "Pass query, role or both.",
  });

export const ComputerUseFindTextInputSchema = z
  .object({
    app: appField,
    query: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .optional()
      .describe("Only lines containing this text (case and accents ignored). Omit to read every line."),
    max_results: maxResults.describe("Maximum lines to return (default 80)."),
  })
  .strict();

export const ComputerUseHoverInputSchema = z
  .object({
    app: appField,
    element_index: elementIndex.optional(),
    x: coordinate.optional().describe("Window x coordinate, used when element_index is omitted."),
    y: coordinate.optional().describe("Window y coordinate, used when element_index is omitted."),
  })
  .strict();

export const ComputerUsePerformActionInputSchema = z
  .object({
    app: appField,
    element_index: elementIndex,
    action: z
      .enum(COMPUTER_USE_PERFORMABLE_ACTIONS)
      .describe("show_menu opens a control's context menu; increment/decrement step sliders and steppers; confirm/cancel answer dialogs; press, pick, raise, scroll_to_visible and open as named."),
  })
  .strict();

export const ComputerUseSetValueInputSchema = z
  .object({
    app: appField,
    element_index: elementIndex,
    value: z
      .string()
      .max(COMPUTER_USE_MAX_SET_VALUE_CHARS)
      .describe("The whole new value: text for a text field, text area, combo box or search field; a number for a slider or stepper. Replaces what is there."),
  })
  .strict();

export const ComputerUseReadTextInputSchema = z
  .object({
    app: appField,
    max_lines: z.number().int().min(1).max(400).optional().describe("Maximum lines to return (default 400)."),
  })
  .strict();

export const ComputerUseSelectOptionInputSchema = z
  .object({
    app: appField,
    element_index: elementIndex,
    option: z
      .string()
      .trim()
      .min(1)
      .max(500)
      .describe("The option to choose: its visible name for a popup, radio group or tab group; on/off for a checkbox or switch; a number for a slider or stepper; the text for a combo box."),
  })
  .strict();

export const ComputerUseReadTextInputJsonSchema = lazyToolJsonSchema(ComputerUseReadTextInputSchema);
export const ComputerUseSelectOptionInputJsonSchema = lazyToolJsonSchema(ComputerUseSelectOptionInputSchema);
export const ComputerUseFindElementsInputJsonSchema = lazyToolJsonSchema(ComputerUseFindElementsInputSchema);
export const ComputerUseFindTextInputJsonSchema = lazyToolJsonSchema(ComputerUseFindTextInputSchema);
export const ComputerUseHoverInputJsonSchema = lazyToolJsonSchema(ComputerUseHoverInputSchema);
export const ComputerUsePerformActionInputJsonSchema = lazyToolJsonSchema(ComputerUsePerformActionInputSchema);
export const ComputerUseSetValueInputJsonSchema = lazyToolJsonSchema(ComputerUseSetValueInputSchema);

/**
 * What the target looked like just after a foreground action (action verification). It crosses
 * the helper, Main and Host process boundaries, so it is validated before it is shown.
 */
export const ComputerUseActionObservationSchema = z.object({
  frontmostApp: z.string().max(256).nullable().optional(),
  targetFrontmost: z.boolean(),
  windowTitle: z.string().max(512).nullable().optional(),
  windowCount: z.number().int().min(0).max(10_000).nullable().optional(),
  focused: z
    .object({ role: z.string().max(128), label: z.string().max(256).nullable().optional() })
    .nullable()
    .optional(),
});
export type ComputerUseActionObservation = z.infer<typeof ComputerUseActionObservationSchema>;
