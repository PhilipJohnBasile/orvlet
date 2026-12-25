// ============================================================
// Chart Tool - a deterministic SVG chart written into the workspace
// ============================================================

import { z } from "zod";
import { contractInteger } from "../schema-integer.js";
import { lazyToolJsonSchema } from "./json-schema.js";
import type { ToolContractDeclaration } from "./contract.js";

export const CHART_TOOL_NAME = "Chart";
export const CHART_MAX_POINTS = 50;

export const ChartPointSchema = z
  .object({
    label: z.string().trim().min(1).max(80),
    value: z.number().finite(),
  })
  .strict();

export const ChartInputSchema = z
  .object({
    title: z.string().trim().min(1).max(200).optional().describe("Chart title"),
    kind: z.enum(["bar", "line", "pie"]).describe("bar, line or pie"),
    data: z.array(ChartPointSchema).min(1).max(CHART_MAX_POINTS).describe(`1 to ${CHART_MAX_POINTS} labelled values`),
    path: z.string().trim().min(1).max(1024).optional().describe("SVG file inside the workspace; default charts/<title>.svg"),
    width: contractInteger().min(320).max(2000).optional(),
    height: contractInteger().min(240).max(1200).optional(),
  })
  .strict()
  .refine((input) => input.kind !== "pie" || input.data.every((point) => point.value >= 0), {
    message: "A pie chart needs values of zero or more.",
    path: ["data"],
  })
  .refine((input) => input.kind !== "pie" || input.data.some((point) => point.value > 0), {
    message: "A pie chart needs at least one value above zero.",
    path: ["data"],
  });

export type ChartInput = z.infer<typeof ChartInputSchema>;

export const ChartInputJsonSchema = lazyToolJsonSchema(ChartInputSchema);

export const ChartOutputSchema = z
  .object({
    path: z.string().min(1),
    kind: z.enum(["bar", "line", "pie"]),
    points: contractInteger().nonnegative(),
    bytes: contractInteger().nonnegative(),
  })
  .strict();

export type ChartOutput = z.infer<typeof ChartOutputSchema>;

export const ChartOutputJsonSchema = lazyToolJsonSchema(ChartOutputSchema);

export const CHART_TOOL_CONTRACT: ToolContractDeclaration = {
  capability: "chart",
  executionMode: "client",
  inputSchema: ChartInputJsonSchema,
  outputSchema: ChartOutputJsonSchema,
  permission: {
    permission: "edit",
    reason: "Chart writes one SVG image file inside the workspace",
    riskLevel: "low",
    sideEffectScope: "workspace",
    needsApproval: true,
    patternSources: ["path"],
    alwaysAllowPatternSources: ["path"],
    denyPriority: "beforeAsk",
    ruleKey: "Edit",
  },
  resultBudget: {
    maxInlineBytes: 2_000,
    maxModelBytes: 2_000,
    strategy: "truncate",
    preview: { maxLines: 10, direction: "head" },
  },
  timeout: {
    defaultMs: 30_000,
    maxMs: 60_000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Chart was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: true,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
