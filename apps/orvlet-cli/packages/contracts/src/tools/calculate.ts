// Calculate: exact arithmetic so the model never guesses a sum (specs/calculate-tool.md).
import { z } from "zod";
import { lazyToolJsonSchema } from "./json-schema.js";

export const CALCULATE_TOOL_NAME = "Calculate";
export const CALCULATE_MAX_EXPRESSION_CHARS = 1000;

export const CalculateInputSchema = z
  .object({
    expression: z
      .string()
      .min(1)
      .max(CALCULATE_MAX_EXPRESSION_CHARS)
      .describe("Arithmetic using + - * / % ^, parentheses, unary minus and decimals."),
  })
  .strict();

export const CalculateOutputSchema = z
  .object({
    expression: z.string(),
    /** Exact result: a decimal when it terminates, otherwise a reduced fraction. */
    result: z.string(),
    exact: z.literal(true),
    /** Reduced fraction numerator/denominator, present when the result is not an integer. */
    fraction: z.string().optional(),
    /** Rounded decimal approximation, present only when the exact result does not terminate. */
    approximation: z.string().optional(),
  })
  .strict();

export type CalculateInput = z.infer<typeof CalculateInputSchema>;
export type CalculateOutput = z.infer<typeof CalculateOutputSchema>;
export const CalculateInputJsonSchema = lazyToolJsonSchema(CalculateInputSchema);
export const CalculateOutputJsonSchema = lazyToolJsonSchema(CalculateOutputSchema);
