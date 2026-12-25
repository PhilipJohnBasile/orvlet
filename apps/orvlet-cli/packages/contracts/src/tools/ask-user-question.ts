// ============================================================
// AskUserQuestion Tool - user clarification questions
// ============================================================
// References: interactive clarification tool behavior

import { z } from "zod";
import { lazyJsonSchema, lazyToolJsonSchema, toToolJsonSchema } from "./json-schema.js";

export const ASK_USER_QUESTION_TOOL_NAME = "AskUserQuestion";
export const ASK_USER_QUESTION_TOOL_CHIP_WIDTH = 12;

const HTML_PREVIEW_MARKER_PATTERN = /<!doctype\b|<!--|<\/?\s*[a-z][a-z0-9:-]*(?:\s[^<>]*)?>/i;
const HTML_PREVIEW_TAG_PATTERN = /<\/?\s*[a-z][a-z0-9:-]*(?:\s[^<>]*)?>/i;
const HTML_PREVIEW_DOCUMENT_PATTERN = /<!doctype\b|<\/?\s*(?:html|body)\b/i;
const HTML_PREVIEW_SCRIPT_STYLE_PATTERN = /<\/?\s*(?:script|style)\b/i;

export const AskUserQuestionOptionSchema = z
  .object({
    label: z
      .string()
      .describe(
        "Short selectable choice text (roughly 1 to 5 words) identifying this option.",
      ),
    description: z
      .string()
      .describe(
        "Brief explanation of this option's effect, trade-offs, or scope.",
      ),
    preview: z
      .string()
      .optional()
      .describe(
        "Optional snippet or layout preview shown while this option is highlighted for visual comparison.",
      ),
  })
  .strict()
  .superRefine((option, context) => {
    if (option.preview !== undefined) {
      validateAskUserQuestionPreview(option.preview, context);
    }
  });

export type AskUserQuestionOption = z.infer<typeof AskUserQuestionOptionSchema>;

export const AskUserQuestionSchema = z
  .object({
    question: z
      .string()
      .describe(
        'Full question prompt ending in a question mark (e.g., "Which storage format should we use?"). Match wording when multiSelect is enabled.',
      ),
    header: z
      .string()
      .describe(
        'Compact tag label of at most 12 characters (for example: "Storage", "Format", "Scope").',
      ),
    options: z
      .array(AskUserQuestionOptionSchema)
      .max(4)
      .describe(
        "Two to four distinct choices (or an empty array for a single freeText prompt). Omit any custom 'Other' entry because Orvlet appends one automatically.",
      ),
    freeText: z.boolean().optional().describe("Ask for typed text only. Use one question with options: [] and multiSelect: false."),
    multiSelect: z
      .boolean()
      .default(false)
      .describe(
        "Enable multi-selection when more than one choice may apply at the same time.",
      ),
  })
  .strict()
  .superRefine((question, context) => {
    if (question.freeText) {
      if (question.options.length || question.multiSelect || !question.question.trim() || !question.header.trim()) {
        context.addIssue({ code: z.ZodIssueCode.custom, message: "A text question needs a prompt, a header and no choices or multi-select." });
      }
    } else if (question.options.length < 2) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["options"], message: "Provide two to four choices." });
    }
    const labels = question.options.map((option) => option.label);
    if (labels.length !== new Set(labels).size) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Option labels must be unique within each question",
        path: ["options"],
      });
    }

    if (labels.some((label) => label.trim().toLowerCase() === "other")) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Do not include an Other option; clients provide it automatically",
        path: ["options"],
      });
    }
  });

export type AskUserQuestion = z.infer<typeof AskUserQuestionSchema>;

export const AskUserQuestionAnnotationSchema = z
  .object({
    preview: z
      .string()
      .optional()
      .describe("Selected option preview snippet, when previews were supplied."),
    notes: z.string().optional().describe("Free-text notes the user added to their selection."),
  })
  .strict();

export type AskUserQuestionAnnotation = z.infer<typeof AskUserQuestionAnnotationSchema>;

const AskUserQuestionMetadataSchema = z
  .object({
    source: z
      .string()
      .optional()
      .describe(
        'Optional tag identifying which internal command or workflow originated the prompt.',
      ),
  })
  .strict();

export const AskUserQuestionInputSchema = z
  .object({
    questions: z
      .array(AskUserQuestionSchema)
      .min(1)
      .max(4)
      .describe("Questions to present to the user (1 to 4)."),
    answers: z
      .record(z.string(), z.string())
      .optional()
      .describe("Populated by Orvlet's interaction handler after the user responds."),
    annotations: z
      .record(z.string(), AskUserQuestionAnnotationSchema)
      .optional()
      .describe(
        "Optional user notes or selected previews recorded per question, keyed by question prompt.",
      ),
    metadata: AskUserQuestionMetadataSchema.optional().describe(
      "Optional internal metadata omitted from the rendered prompt.",
    ),
    /**
     * Row 2514: an A2UI surface shown with the question. Pressing one of its event actions returns
     * `{version, actionId, callId, status, result}` as this question's answer, so the agent receives
     * the action response as a correlated tool result.
     */
    a2ui: z
      .string()
      .max(64 * 1024)
      .optional()
      .describe("Optional A2UI messages (JSON) shown with the question; a pressed action becomes the answer."),
  })
  .strict()
  .superRefine((input, context) => {
    if (input.questions.some((item) => item.freeText) && (input.questions.length !== 1 || input.a2ui !== undefined)) {
      context.addIssue({ code: z.ZodIssueCode.custom, path: ["questions"], message: "Ask one text question without a form." });
    }
    const questions = input.questions.map((question) => question.question);
    if (questions.length !== new Set(questions).size) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Question texts must be unique",
        path: ["questions"],
      });
    }
  });

export type AskUserQuestionInput = z.infer<typeof AskUserQuestionInputSchema>;

export const AskUserQuestionAnsweredInputSchema = AskUserQuestionInputSchema.superRefine(
  (input, context) => {
    // Questions are used for optional clarification, and users can answer complete, partial or zero; only answers field
    // The complete lack of permission The stage has not yet been completed, it must be stopped handler implementation in advance.
    if (input.answers === undefined) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Answers have not been collected yet",
        path: ["answers"],
      });
      return;
    }
    for (const [question, answer] of Object.entries(input.answers)) {
      if (answer.trim().length === 0) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          message: `Blank answer is not allowed for question: ${question}`,
          path: ["answers", question],
        });
      }
    }
  },
);

export const AskUserQuestionOutputSchema = z
  .object({
    questions: z.array(AskUserQuestionSchema).min(1).max(4),
    answers: z.record(z.string(), z.string()).describe("User answers keyed by question text."),
    annotations: z
      .record(z.string(), AskUserQuestionAnnotationSchema)
      .optional()
      .describe("Optional per-question annotations keyed by question text."),
  })
  .strict();

export type AskUserQuestionOutput = z.infer<typeof AskUserQuestionOutputSchema>;

export const AskUserQuestionInputJsonSchema = lazyJsonSchema(() =>
  withRequiredDefaultedMultiSelect(toToolJsonSchema(AskUserQuestionInputSchema)),
);

export const AskUserQuestionOutputJsonSchema = lazyToolJsonSchema(AskUserQuestionOutputSchema);

function withRequiredDefaultedMultiSelect<T extends Record<string, unknown>>(schema: T): T {
  const questionItem = readSchemaPath(schema, ["properties", "questions", "items"]) as
    | Record<string, unknown>
    | undefined;
  if (!questionItem) return schema;

  const required = questionItem.required;
  if (!Array.isArray(required)) return schema;

  // provider-visible schema medium multiSelect There is default false,
  // But it still appears required when it works; when it works Zod default Continue to allow old calls to ignore the field.
  if (!required.includes("multiSelect")) {
    required.push("multiSelect");
  }
  return schema;
}

function readSchemaPath(schema: Record<string, unknown>, path: readonly string[]): unknown {
  let current: unknown = schema;
  for (const segment of path) {
    if (typeof current !== "object" || current === null || Array.isArray(current)) {
      return undefined;
    }
    current = (current as Record<string, unknown>)[segment];
  }
  return current;
}

function validateAskUserQuestionPreview(preview: string, context: z.RefinementCtx): void {
  if (!HTML_PREVIEW_MARKER_PATTERN.test(preview)) {
    return;
  }

  if (HTML_PREVIEW_DOCUMENT_PATTERN.test(preview)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "HTML preview must be a fragment without html, body, or doctype",
      path: ["preview"],
    });
  }

  if (HTML_PREVIEW_SCRIPT_STYLE_PATTERN.test(preview)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "HTML preview cannot contain script or style tags",
      path: ["preview"],
    });
  }

  if (!HTML_PREVIEW_TAG_PATTERN.test(preview)) {
    context.addIssue({
      code: z.ZodIssueCode.custom,
      message: "HTML preview must contain an HTML tag",
      path: ["preview"],
    });
  }
}
