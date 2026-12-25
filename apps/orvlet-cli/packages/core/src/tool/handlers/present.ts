// ============================================================
// Present Tool Handler - declare and present final deliverables
// ============================================================
// Evidence for parity ledger row 405 (Deliverables present tool).

import {
  PRESENT_TOOL_NAME,
  PresentInputJsonSchema,
  PresentInputSchema,
  PresentOutputJsonSchema,
  PresentOutputSchema,
  type PresentInput,
  type PresentOutput,
} from "@orvlet/contracts";
import type { ToolEntry, ToolHandler } from "../types.js";

const PRESENT_DESCRIPTION = [
  "Declares and presents the final deliverables (files created/modified, artifacts, reports, or links) produced by this task alongside an executive summary.",
  "Use when concluding a task or milestone so the user receives a structured, reviewable summary of all key outputs.",
].join(" ");

const presentHandler: ToolHandler = async (input, context) => {
  const parsed = PresentInputSchema.parse(input) as PresentInput;

  // Normalize deliverable paths relative to workspace if workspaceRoot is available
  const normalizedDeliverables = parsed.deliverables.map((item) => {
    let cleanPath = item.path?.trim();
    if (cleanPath && context.workspaceRoot && cleanPath.startsWith(context.workspaceRoot)) {
      cleanPath = cleanPath.slice(context.workspaceRoot.length).replace(/^[/\\]+/, "");
    }
    return {
      ...item,
      ...(cleanPath !== undefined ? { path: cleanPath } : {}),
    };
  });

  const output: PresentOutput = {
    status: "presented",
    count: normalizedDeliverables.length,
    summary: parsed.summary.trim(),
    deliverables: normalizedDeliverables,
  };

  return PresentOutputSchema.parse(output);
};

export const presentToolEntry: ToolEntry = {
  capability: "Present final deliverables and task outputs to the user",
  metadata: {
    name: PRESENT_TOOL_NAME,
    description: PRESENT_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
    providerVisible: true,
  },
  inputSchema: PresentInputJsonSchema,
  outputSchema: PresentOutputJsonSchema,
  handler: presentHandler,
  permission: {
    permission: "read",
    reason: "Present declares deliverables and formats task summaries",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: 65536,
    maxModelBytes: 65536,
    strategy: "truncate",
  },
  timeout: {
    kind: "none",
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "Present was cancelled",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};
