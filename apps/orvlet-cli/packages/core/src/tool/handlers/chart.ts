// Chart (specs/chart-tool.md; ledger row 2382): renders one deterministic SVG chart and writes it
// inside the workspace. Asks like Edit because it writes a file; preview is not offered.
import {
  CHART_TOOL_CONTRACT,
  CHART_TOOL_NAME,
  ChartInputJsonSchema,
  ChartInputSchema,
  ChartOutputJsonSchema,
  ChartOutputSchema,
} from "@orvlet/contracts";
import { renderChartSvg } from "../chart.js";
import { failure, slug, writeWorkspaceText } from "../security-workflow/common.js";
import type { ToolEntry, ToolHandler } from "../types.js";

const DESCRIPTION = [
  "Draws a chart and saves it as an SVG image inside the workspace.",
  "",
  "- kind: bar, line or pie; data: 1 to 50 labelled numbers.",
  "- path defaults to charts/<title>.svg. The file is written atomically and asks like Edit.",
  "- Use it when the user asks for a chart or a picture of numbers; do not paste SVG into the reply.",
].join("\n");

const handler: ToolHandler = async (input, context) => {
  const parsed = ChartInputSchema.parse(input);
  const title = parsed.title ?? "Chart";
  const requested = parsed.path?.trim() || `charts/${slug(title, "chart")}.svg`;
  const content = renderChartSvg({
    title,
    kind: parsed.kind,
    data: parsed.data,
    ...(parsed.width ? { width: parsed.width } : {}),
    ...(parsed.height ? { height: parsed.height } : {}),
  });
  if (context.abortSignal.aborted) return failure("Chart was cancelled.");
  const written = await writeWorkspaceText(context, requested.endsWith(".svg") ? requested : `${requested}.svg`, content);
  if ("error" in written) return failure(written.error);
  return {
    path: written.shown,
    kind: parsed.kind,
    points: parsed.data.length,
    bytes: new TextEncoder().encode(content).length,
  };
};

function formatModelContent(output: unknown): string {
  const parsed = ChartOutputSchema.safeParse(output);
  if (!parsed.success) return "No chart was written.";
  const { path, kind, points, bytes } = parsed.data;
  return `Wrote ${path}: a ${kind} chart with ${points} value(s), ${bytes} bytes. Open the file to see it.`;
}

export const chartToolEntry: ToolEntry = {
  ...CHART_TOOL_CONTRACT,
  metadata: {
    name: CHART_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: false,
    destructive: false,
    concurrentSafe: false,
    timeoutMs: 30_000,
    maxOutputBytes: 2_000,
    sideEffectScope: "workspace",
    riskLevel: "low",
    needsApproval: true,
    allowedInPlanMode: false,
  },
  handler: handler as ToolHandler,
  formatModelContent,
  inputSchema: ChartInputJsonSchema,
  outputSchema: ChartOutputJsonSchema,
  runtimeInputSchema: ChartInputSchema,
  runtimeOutputSchema: ChartOutputSchema,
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
};
