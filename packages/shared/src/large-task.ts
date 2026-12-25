// Larger tasks from any conversation (rows 2770, 2777). The classifier runs on this Mac before a
// send: it decides whether a chat message is a larger job that should start with a plan. The
// verifier checks a planned task's result locally before it is presented as done.
export type LargeTaskDeliverable = "report" | "spreadsheet" | "presentation" | "document" | "code" | "analysis";

export interface LargeTaskClassification {
  kind: "chat" | "task";
  /** 0–1; ≥ 0.5 is a larger task. */
  score: number;
  deliverables: LargeTaskDeliverable[];
  /** Short, user-facing reasons ("asks for a report", "several steps"). */
  reasons: string[];
}

const DELIVERABLE_WORDS: ReadonlyArray<{ kind: LargeTaskDeliverable; pattern: RegExp; reason: string }> = [
  {
    kind: "report",
    pattern: /\b(?:(?:a|an|the|write|create|build|make|prepare|draft|generate)\b[^.\n]{0,40}\breport\b|report\.(?:md|docx|pdf|txt)\b)/iu,
    reason: "asks for a report",
  },
  { kind: "spreadsheet", pattern: /\b(?:spreadsheet|xlsx|csv|workbook|budget sheet|tracker)\b/iu, reason: "asks for a spreadsheet" },
  { kind: "presentation", pattern: /\b(?:presentation|slide deck|slides|deck|powerpoint|pptx|keynote)\b/iu, reason: "asks for a presentation" },
  {
    kind: "document",
    pattern: /\b(?:(?:a|an|the|write|create|build|make|prepare|draft|generate)\b[^.\n]{0,40}\b(?:document|docx|proposal|contract|letter|guide|handbook|essay)\b|(?:docx|proposal|contract|letter|guide|handbook|essay)\.(?:md|docx|pdf|txt)\b)/iu,
    reason: "asks for a document",
  },
  { kind: "code", pattern: /\b(?:implement|refactor|build (?:an? )?(?:app|feature|tool)|fix the bug|test suite|migration)\b/iu, reason: "asks for code changes" },
  { kind: "analysis", pattern: /\b(?:analy[sz]e|research|compare|investigate|audit|review .+ and (?:report|summari[sz]e))\b/iu, reason: "asks for research or analysis" },
];

const MULTI_STEP = /\b(?:first|then|next|after that|finally|step \d|1\.|2\.|3\.)\b/iu;
const CREATE_VERB = /\b(?:write|create|build|make|generate|draft|prepare|design|produce)\b/iu;
const LONG_BODY = 320;
const VERY_LONG_BODY = 800;

/**
 * A local rule-and-score classifier. It never calls a model or the network, so the same input
 * always produces the same mode choice and the user can override it with one tap.
 */
export function classifyLargeTask(text: string): LargeTaskClassification {
  const trimmed = text.trim();
  const deliverables: LargeTaskDeliverable[] = [];
  const reasons: string[] = [];
  let score = 0;
  for (const entry of DELIVERABLE_WORDS) {
    if (!entry.pattern.test(trimmed)) continue;
    deliverables.push(entry.kind);
    reasons.push(entry.reason);
    score += 0.45;
  }
  if (deliverables.length > 0 && CREATE_VERB.test(trimmed)) {
    score += 0.1;
    reasons.push("asks you to make it");
  }
  if (deliverables.length > 1) {
    score += 0.15;
    reasons.push("more than one deliverable");
  }
  if (MULTI_STEP.test(trimmed)) {
    score += 0.15;
    reasons.push("several steps");
  }
  if (trimmed.length >= VERY_LONG_BODY) {
    score += 0.25;
    reasons.push("a long brief");
  } else if (trimmed.length >= LONG_BODY) {
    score += 0.12;
    reasons.push("a detailed brief");
  }
  if (/\b(?:save (?:it|the file)|create (?:a )?file|write .+ to (?:a )?file)\b/iu.test(trimmed)) {
    score += 0.1;
    reasons.push("asks for a file");
  }
  const bounded = Math.min(1, Math.round(score * 100) / 100);
  return {
    kind: bounded >= 0.5 ? "task" : "chat",
    score: bounded,
    deliverables: [...new Set(deliverables)],
    reasons: reasons.slice(0, 4),
  };
}

export interface PlannedTaskStep {
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
}

export interface PlannedTaskToolCall {
  name: string;
  status: "pending" | "running" | "completed" | "error";
}

export interface PlannedTaskVerificationCheck {
  id: "steps" | "progress" | "deliverable" | "tools";
  label: string;
  ok: boolean;
}

export interface PlannedTaskVerification {
  planned: boolean;
  ok: boolean;
  checks: PlannedTaskVerificationCheck[];
  completedSteps: number;
  totalSteps: number;
  deliverables: number;
}

const DELIVERABLE_TOOLS = new Set(["present", "CreateDocument", "Write", "Edit", "MultiEdit", "ApplyPatch"]);

/**
 * A local verifier for a planned task. It checks the plan's own steps and the recorded tool
 * results; it makes no model request and no network call.
 */
export function verifyPlannedTask(input: {
  steps: readonly PlannedTaskStep[];
  toolCalls: readonly PlannedTaskToolCall[];
}): PlannedTaskVerification {
  const steps = input.steps;
  const completedSteps = steps.filter((step) => step.status === "completed").length;
  const deliverables = input.toolCalls.filter((call) => call.status === "completed" && DELIVERABLE_TOOLS.has(call.name)).length;
  const failed = input.toolCalls.filter((call) => call.status === "error");
  const failedNames = [...new Set(failed.map((call) => call.name))];
  const checks: PlannedTaskVerificationCheck[] = [
    { id: "steps", label: "The task wrote a plan", ok: steps.length > 0 },
    {
      id: "progress",
      label: steps.length === 0 ? "No plan steps to finish" : `${completedSteps} of ${steps.length} plan steps complete`,
      ok: steps.length > 0 && completedSteps === steps.length,
    },
    {
      id: "deliverable",
      label: deliverables > 0 ? `${deliverables} deliverable${deliverables === 1 ? "" : "s"} recorded` : "No deliverable was recorded",
      ok: deliverables > 0,
    },
    {
      id: "tools",
      label:
        failed.length === 0
          ? "No tool failed"
          : `${failed.length} tool call${failed.length === 1 ? "" : "s"} failed${failedNames.length ? ` (${failedNames.slice(0, 3).join(", ")})` : ""}`,
      ok: failed.length === 0,
    },
  ];
  return {
    planned: steps.length > 0,
    ok: checks.every((check) => check.ok),
    checks,
    completedSteps,
    totalSteps: steps.length,
    deliverables,
  };
}
