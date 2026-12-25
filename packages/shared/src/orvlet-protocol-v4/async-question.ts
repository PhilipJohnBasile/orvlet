import { z } from "zod";
export const ASYNC_QUESTION_TOOL_NAME = "AskUserQuestionAsync";
export const asyncQuestionInputSchema = z
  .object({
    questions: z
      .array(
        z
          .object({
            header: z.string().trim().min(1).max(80),
            question: z.string().trim().min(1).max(4000),
            options: z
              .array(
                z
                  .object({
                    label: z.string().trim().min(1).max(200),
                    description: z.string().max(2000),
                    // Additive (row 2073): the recommended option explains why it beats the others.
                    recommended: z.boolean().optional(),
                    why: z.string().max(2000).optional(),
                  })
                  .strict(),
              )
              .min(2)
              .max(4),
            multiSelect: z.boolean().default(false),
          })
          .strict(),
      )
      .min(1)
      .max(4),
  })
  .strict();
export const asyncQuestionAnswerSchema = z
  .object({
    messageId: z.string().min(1).max(256),
    toolCallId: z.string().min(1).max(256),
    question: asyncQuestionInputSchema,
  })
  .strict();
export type AsyncQuestionAnswer = z.infer<typeof asyncQuestionAnswerSchema>;
export function asyncQuestionCommandId(
  answer: Pick<AsyncQuestionAnswer, "messageId" | "toolCallId">,
): string {
  return `question-answer:${encodeURIComponent(answer.messageId)}:${encodeURIComponent(answer.toolCallId)}`;
}
