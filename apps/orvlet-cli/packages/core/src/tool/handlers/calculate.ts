import {
  CALCULATE_TOOL_NAME,
  CalculateInputJsonSchema,
  CalculateInputSchema,
  CalculateOutputJsonSchema,
  CalculateOutputSchema,
  type CalculateOutput,
} from "@orvlet/contracts";
import type { ToolEntry } from "../types.js";
import { CalculateError, evaluateExact, formatExact } from "./calculate-evaluator.js";

export const calculateToolEntry: ToolEntry = {
  capability: "Evaluate arithmetic exactly instead of guessing the answer",
  metadata: {
    name: CALCULATE_TOOL_NAME,
    description:
      "Evaluate an arithmetic expression exactly (no rounding): + - * / % ^, parentheses, unary minus, decimals. 0.1+0.2 gives 0.3; 1/3 gives the fraction 1/3 with an approximation. Use it for any sum the answer depends on.",
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    maxOutputBytes: 16_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
  },
  inputSchema: CalculateInputJsonSchema,
  outputSchema: CalculateOutputJsonSchema,
  runtimeInputSchema: CalculateInputSchema,
  runtimeOutputSchema: CalculateOutputSchema,
  handler: async (input) => {
    const { expression } = CalculateInputSchema.parse(input);
    try {
      const formatted = formatExact(evaluateExact(expression));
      return { expression, exact: true, ...formatted } satisfies CalculateOutput;
    } catch (error) {
      if (error instanceof CalculateError) {
        return { result: false, errorCode: 1, message: `calculate_invalid: ${error.message}` };
      }
      throw error;
    }
  },
  formatModelContent: (output) => {
    const parsed = CalculateOutputSchema.safeParse(output);
    if (!parsed.success) return "Calculate returned an invalid result.";
    const o = parsed.data;
    return `${o.expression} = ${o.result}${o.approximation ? ` (≈ ${o.approximation})` : ""}`;
  },
  permission: {
    permission: "calculate",
    reason: "Calculate evaluates arithmetic in memory",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["toolName"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 16_000, maxModelBytes: 16_000, strategy: "truncate", preview: { maxBytes: 16_000, direction: "head" } },
  timeout: { kind: "none" },
  cancellation: { supported: false, cleanup: "none", userVisibleMessage: "Calculate was cancelled." },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
