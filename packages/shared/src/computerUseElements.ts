/**
 * Computer Use commands for finding controls and on-screen text, element actions and hover
 * (specs/computer-use.md, "Finding controls" and "Element actions"). Kept apart from
 * computerUse.ts so that file stays within the size limit; the command schema there includes them.
 */
import { z } from "zod";

const appSchema = z.string().trim().min(1).max(256);
const coordinateSchema = z.number().finite().min(-100_000).max(100_000);
const elementIndexSchema = z.number().int().min(0).max(100_000);

export const COMPUTER_USE_MAX_FIND_RESULTS = 200;
export const COMPUTER_USE_MAX_SET_VALUE_CHARS = 10_000;
export const COMPUTER_USE_MAX_SELECT_OPTION_CHARS = 500;

/** Modifier keys that can be held during a click. */
export const computerUseClickModifierSchema = z.enum(["cmd", "shift", "option", "ctrl"]);
export type ComputerUseClickModifier = z.infer<typeof computerUseClickModifierSchema>;
export const computerUseClickModifiersSchema = z.array(computerUseClickModifierSchema).min(1).max(4);

/** Accessibility actions `performAction` may name (the helper maps them to `AX…` actions). */
export const COMPUTER_USE_PERFORMABLE_ACTIONS = [
  "press",
  "show_menu",
  "increment",
  "decrement",
  "confirm",
  "cancel",
  "pick",
  "raise",
  "scroll_to_visible",
  "open",
] as const;
export const computerUsePerformableActionSchema = z.enum(COMPUTER_USE_PERFORMABLE_ACTIONS);
export type ComputerUsePerformableAction = z.infer<typeof computerUsePerformableActionSchema>;

export const computerUseElementCommandSchemas = [
  z
    .object({
      method: z.literal("findElements"),
      app: appSchema,
      query: z.string().trim().min(1).max(200).optional(),
      role: z.string().trim().min(1).max(64).optional(),
      maxResults: z.number().int().min(1).max(COMPUTER_USE_MAX_FIND_RESULTS).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("findText"),
      app: appSchema,
      query: z.string().trim().min(1).max(200).optional(),
      maxResults: z.number().int().min(1).max(COMPUTER_USE_MAX_FIND_RESULTS).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("moveMouse"),
      app: appSchema,
      elementIndex: elementIndexSchema.optional(),
      x: coordinateSchema.optional(),
      y: coordinateSchema.optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("performAction"),
      app: appSchema,
      elementIndex: elementIndexSchema,
      action: computerUsePerformableActionSchema,
    })
    .strict(),
  z
    .object({
      method: z.literal("readText"),
      app: appSchema,
      maxLines: z.number().int().min(1).max(400).optional(),
    })
    .strict(),
  z
    .object({
      method: z.literal("selectOption"),
      app: appSchema,
      elementIndex: elementIndexSchema,
      option: z.string().trim().min(1).max(COMPUTER_USE_MAX_SELECT_OPTION_CHARS),
    })
    .strict(),
  z
    .object({
      method: z.literal("setValue"),
      app: appSchema,
      elementIndex: elementIndexSchema,
      value: z.string().max(COMPUTER_USE_MAX_SET_VALUE_CHARS),
    })
    .strict(),
] as const;
