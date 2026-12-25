// ============================================================
// AskUserQuestion Tool Handler
// ============================================================

import {
  ASK_USER_QUESTION_TOOL_NAME,
  AskUserQuestionAnsweredInputSchema,
  AskUserQuestionInputSchema,
  AskUserQuestionOutputJsonSchema,
  AskUserQuestionOutputSchema,
  CoreErrorType,
  createCoreError,
  type AskUserQuestionOutput,
} from "@orvlet/contracts";
import { ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT } from "@orvlet/shared";
import type { ToolEntry, ToolHandler } from "../types.js";

const MAX_ASK_USER_QUESTION_MODEL_BYTES = 100_000;

// The advertised schema is hand-sized and carries only what the model sends
// (specs/provider-neutral-models.md, "Prompt size"): answers, annotations and metadata are
// filled in by the permission component, and AskUserQuestionInputSchema stays authoritative.
// multiSelect is required here, as before, though the runtime still defaults it to false.
const ASK_USER_QUESTION_INPUT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["questions"],
  properties: {
    questions: {
      type: "array",
      minItems: 1,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["question", "header", "options", "multiSelect"],
        properties: {
          question: { type: "string" },
          header: { type: "string", description: "Very short chip label, at most 12 characters." },
          options: {
            type: "array",
            minItems: 0,
            description: "Two to four choices, or [] for one freeText question.",
            maxItems: 4,
            items: {
              type: "object",
              additionalProperties: false,
              required: ["label", "description"],
              properties: {
                label: { type: "string" },
                description: { type: "string" },
                preview: { type: "string" },
              },
            },
          },
          multiSelect: { type: "boolean" },
          freeText: { type: "boolean" },
        },
      },
    },
    a2ui: { type: "string", description: "Optional A2UI messages (JSON) shown with the question; a pressed action becomes the answer." },
    // Filled in by the permission component after the user answers; kept bare here because the
    // executor re-validates that modified input against this schema. Never send them yourself.
    answers: { type: "object", description: "Omit this field. Only the user interaction handler supplies answers after the user responds." },
    annotations: { type: "object", description: "Omit this field. Only the user interaction handler supplies annotations." },
    metadata: { type: "object", description: "Omit this field. Reserved for the user interaction handler." },
  },
} as const;

const ASK_USER_QUESTION_DESCRIPTION =
  [
    "Prompt the user when a decision requires their input—such as clarifying ambiguous requirements, choosing among materially different approaches, or completing a mandatory workflow confirmation.",
    "",
    "Guidelines:",
    '- Choice questions automatically offer a custom "Other" entry, so do not add one yourself.',
    "- For a single non-sensitive typed reply, set freeText: true with options: [] and multiSelect: false (and omit a2ui). Never ask for passwords or API keys with this tool.",
    "- Set multiSelect: true when the user may pick multiple options.",
    '- When recommending a default choice, place it first and append "(Recommended)" to its label.',
    "",
    "In plan mode: switch into planning via EnterPlanMode, use this tool to resolve open design or scope questions beforehand, and call ExitPlanMode when ready for plan approval. Never ask for plan approval through AskUserQuestion because the user only sees the finalized plan upon ExitPlanMode.",
    "",
    "Avoid asking about facts you can inspect in the workspace or re-confirming decisions the user already stated; choose sensible defaults for minor details unless confirmation is required.",
    "",
    "Option previews:",
    "Attach the optional `preview` field on single-select options (not supported with multiSelect) whenever side-by-side visual comparison helps—such as layout wireframes, code alternatives, diagrams, or sample configs. Orvlet renders preview text as multi-line Markdown in a monospace pane beside the option list; skip previews when labels and descriptions are sufficient.",
  ].join("\n") + "\n";

const askUserQuestionHandler: ToolHandler = async (input, context) => {
  const parsed = AskUserQuestionAnsweredInputSchema.safeParse(input);

  if (!parsed.success) {
    throw createCoreError(
      CoreErrorType.ToolExecutionFailed,
      "AskUserQuestion requires user answers before execution",
      {
        context: {
          issues: parsed.error.issues.map((issue) => ({
            message: issue.message,
            path: issue.path,
          })),
          toolCallId: context.toolCallId,
          toolName: ASK_USER_QUESTION_TOOL_NAME,
        },
        recoverable: true,
      },
    );
  }

  return {
    questions: parsed.data.questions,
    answers: parsed.data.answers ?? {},
    ...(parsed.data.annotations ? { annotations: parsed.data.annotations } : {}),
  } satisfies AskUserQuestionOutput;
};

export const askUserQuestionToolEntry: ToolEntry = {
  capability:
    "Ask the user multiple-choice clarification questions and continue with their answers",
  requiresUserInteraction: true,
  metadata: {
    name: ASK_USER_QUESTION_TOOL_NAME,
    description: ASK_USER_QUESTION_DESCRIPTION,
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    requiresUserInteraction: true,
    timeoutMs: 30000,
    maxOutputBytes: MAX_ASK_USER_QUESTION_MODEL_BYTES,
    sideEffectScope: "userInteraction",
    riskLevel: "low",
    needsApproval: true,
  },
  handler: askUserQuestionHandler,
  formatModelContent: formatAskUserQuestionModelContent,
  inputSchema: ASK_USER_QUESTION_INPUT_SCHEMA as unknown as ToolEntry["inputSchema"],
  outputSchema: AskUserQuestionOutputJsonSchema,
  runtimeInputSchema: AskUserQuestionInputSchema,
  validateInput(input) {
    // The small provider schema cannot express the relationship between freeText and choices.
    const parsed = AskUserQuestionInputSchema.safeParse(input);
    if (parsed.success) return { result: true };
    return {
      result: false,
      errorCode: 1,
      message: parsed.error.issues[0]?.message ?? "Use two to four choices per question or one written question with freeText, an empty options array and multiSelect set to false.",
    };
  },
  runtimeOutputSchema: AskUserQuestionOutputSchema,
  permission: {
    permission: "userInteraction.askQuestion",
    reason: "AskUserQuestion pauses execution to collect answers from the user",
    riskLevel: "low",
    sideEffectScope: "userInteraction",
    needsApproval: true,
    patternSources: ["toolName", "input"],
    alwaysAllowPatternSources: ["toolName"],
    denyPriority: "beforeAsk",
  },
  resultBudget: {
    maxInlineBytes: MAX_ASK_USER_QUESTION_MODEL_BYTES,
    maxModelBytes: MAX_ASK_USER_QUESTION_MODEL_BYTES,
    strategy: "truncate",
    preview: {
      maxBytes: MAX_ASK_USER_QUESTION_MODEL_BYTES,
      direction: "head",
    },
  },
  timeout: {
    defaultMs: 30000,
    maxMs: 30000,
    allowCallOverride: false,
  },
  cancellation: {
    supported: true,
    cleanup: "none",
    userVisibleMessage: "AskUserQuestion was cancelled before answers were returned",
  },
  trace: {
    required: true,
    propagateToAdapters: false,
    recordInput: "summary",
    recordOutput: "summary",
  },
};

function formatAskUserQuestionModelContent(output: unknown): string {
  const result = output as AskUserQuestionOutput;
  if (Object.keys(result.answers).length === 0) {
    return ASK_USER_QUESTION_NO_ANSWER_MODEL_CONTENT;
  }
  const answersText = Object.entries(result.answers)
    .map(([questionText, answer]) => {
      const annotation = result.annotations?.[questionText];
      const parts = [`"${questionText}"="${answer}"`];
      if (annotation?.preview) {
        parts.push(`selected preview:\n${annotation.preview}`);
      }
      if (annotation?.notes) {
        parts.push(`user notes: ${annotation.notes}`);
      }
      return parts.join(" ");
    })
    .join(", ");

  const unansweredCount = result.questions.filter(
    (question) => !(question.question in result.answers),
  ).length;
  if (unansweredCount > 0) {
    return `The user answered some questions and skipped ${unansweredCount}. Provided answers: ${answersText}. Continue with the provided answers and use your best judgment for the unanswered questions; do not invent user preferences.`;
  }

  return `User has answered your questions: ${answersText}. You can now continue with the user's answers in mind.`;
}
