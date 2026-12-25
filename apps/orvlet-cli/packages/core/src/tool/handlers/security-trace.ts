// ============================================================
// security_trace — checks the threat model and traces reachability from each threat's entry point
// (specs/security-finding-validation.md). Read-only; no network.
// ============================================================

import {
  SECURITY_TRACE_TOOL_NAME,
  SecurityTraceInputJsonSchema,
  SecurityTraceInputSchema,
  SecurityTraceOutputJsonSchema,
  SecurityTraceOutputSchema,
  type SecurityTraceOutput,
} from "@orvlet/contracts";
import { commitGraph, workingTreeGraph, type GraphSource } from "../security-validation/graph-source.js";
import { traceThreat } from "../security-validation/graph-source.js";
import { readThreatModel, resolveCommit, workspaceRelative } from "../security-validation/files.js";
import type { ToolEntry, ToolHandler, ToolHandlerFailure } from "../types.js";

const LEAD_NOTE =
  "Reachability is a static, name-based call graph: a lead, not proof. Only a reproduction with security_validate shows a finding is real.";

const DESCRIPTION = [
  "Checks the workspace threat model (.orvlet/threat-model.json: assets, entry points, trust boundaries, threats with",
  "reproduction commands) and traces, per threat, whether its sink is reachable from its entry point in a static call",
  "graph of the JavaScript/TypeScript/Python code (working tree, or a commit with revision). With file and line it",
  "traces to the function holding that line. Read-only. Reachability is a lead, not proof.",
].join(" ");

function failure(message: string): ToolHandlerFailure {
  return { result: false, errorCode: 1, message };
}

const securityTraceHandler: ToolHandler = async (input, context) => {
  const parsed = SecurityTraceInputSchema.parse(input);
  if (!context.fileSystemPort) return failure("security_trace needs file access in this session.");
  if ((parsed.file === undefined) !== (parsed.line === undefined)) return failure("Give file and line together.");
  const read = await readThreatModel(context, parsed.threat_model);
  if ("error" in read) return failure(read.error);
  const base = { threatModel: read.path.shown, traces: [], filesIndexed: 0, functionsIndexed: 0 };
  if (!read.ok) return { ...base, valid: false, problems: read.problems, notes: [] } satisfies SecurityTraceOutput;
  const threats = parsed.threat_id ? read.model.threats.filter((threat) => threat.id === parsed.threat_id) : read.model.threats;
  if (threats.length === 0) return failure(`The threat model has no threat ${parsed.threat_id}.`);
  let target: { file: string; line: number } | undefined;
  if (parsed.file !== undefined && parsed.line !== undefined) {
    const file = await workspaceRelative(context, parsed.file);
    if (!file) return failure(`${parsed.file} is not inside the workspace.`);
    target = { file, line: parsed.line };
  }
  let source: GraphSource;
  const notes: string[] = [];
  if (parsed.revision) {
    const commit = await resolveCommit(context, SECURITY_TRACE_TOOL_NAME, parsed.revision);
    if ("error" in commit) return failure(commit.error);
    const graph = await commitGraph(context, SECURITY_TRACE_TOOL_NAME, commit.commit);
    if ("error" in graph) return failure(graph.error);
    source = graph;
    notes.push(`Traced the code at ${commit.commit}.`);
  } else {
    source = await workingTreeGraph(context);
    notes.push("Traced the working tree.");
  }
  const output: SecurityTraceOutput = {
    ...base,
    valid: true,
    problems: [],
    traces: threats.map((threat) => ({ threatId: threat.id, entryPoint: threat.entryPoint, ...traceThreat(source.graph, read.model, threat, target) })),
    filesIndexed: source.files,
    functionsIndexed: source.graph.definitions.length,
    notes: [...notes, ...source.notes],
  };
  return output;
};

function formatModelContent(output: unknown): string {
  const parsed = SecurityTraceOutputSchema.safeParse(output);
  if (!parsed.success) return "The trace produced no readable result.";
  const data = parsed.data;
  if (!data.valid) return [`The threat model ${data.threatModel} is not valid:`, ...data.problems.map((problem) => `- ${problem}`)].join("\n");
  const lines = [`Threat model ${data.threatModel} is valid. ${data.functionsIndexed} function(s) in ${data.filesIndexed} file(s) indexed.`];
  for (const trace of data.traces) {
    const reach = trace.reachability;
    lines.push(`${trace.threatId}: ${trace.entryPoint} -> ${trace.target}: ${reach.status}`);
    if (reach.path.length > 0) lines.push(`    ${reach.path.map((step) => `${step.symbol} (${step.file}:${step.line})`).join(" -> ")}`);
    if (reach.reason) lines.push(`    ${reach.reason}`);
  }
  lines.push(...data.notes, LEAD_NOTE);
  return lines.join("\n");
}

export const securityTraceToolEntry: ToolEntry = {
  capability: "Check the threat model and trace reachability of security findings",
  metadata: {
    name: SECURITY_TRACE_TOOL_NAME,
    description: DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    timeoutMs: 120_000,
    maxOutputBytes: 100_000,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    allowedInPlanMode: true,
  },
  handler: securityTraceHandler,
  formatModelContent,
  inputSchema: SecurityTraceInputJsonSchema,
  outputSchema: SecurityTraceOutputJsonSchema,
  runtimeInputSchema: SecurityTraceInputSchema,
  runtimeOutputSchema: SecurityTraceOutputSchema,
  permission: {
    permission: "read",
    reason: "security_trace only reads the threat model, source files and Git objects",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["input"],
    alwaysAllowPatternSources: ["input"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 100_000, maxModelBytes: 50_000, strategy: "truncate", preview: { maxBytes: 50_000, direction: "head" } },
  timeout: { defaultMs: 120_000, maxMs: 120_000, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "security_trace was cancelled" },
  trace: { required: true, propagateToAdapters: true, recordInput: "summary", recordOutput: "summary" },
};
