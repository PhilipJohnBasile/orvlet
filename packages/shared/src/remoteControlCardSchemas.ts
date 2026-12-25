// Additive runtime-validated card schemas for phone approvals and agent questions (row 3203,
// specs/remote-control.md). Kept separate so remoteControl.ts stays concise and strict.
import { z } from "zod";

export const REMOTE_CONTROL_MAX_STRUCTURED_QUESTIONS = 12;
export const REMOTE_CONTROL_MAX_STRUCTURED_OPTIONS = 24;

const shortText = (max: number) => z.string().max(max);

/** Bounded child-thread provenance shown on phone approval and question cards. */
export const remoteChildThreadMetaSchema = z
  .object({
    agentType: shortText(80),
    childSessionId: shortText(256),
    description: shortText(200).optional(),
  })
  .strict();
export type RemoteChildThreadMeta = z.infer<typeof remoteChildThreadMetaSchema>;

/** Optional category distinguishing environment-link requests from ordinary tool approvals. */
export const remoteApprovalCategorySchema = z.enum(["tool", "environment_link"]);
export type RemoteApprovalCategory = z.infer<typeof remoteApprovalCategorySchema>;

/** Optional question card kind driving phone UI card presentation and Mac-only boundaries. */
export const remoteQuestionKindSchema = z.enum([
  "plain",
  "structured",
  "secret",
  "environment_link",
  "plan",
]);
export type RemoteQuestionKind = z.infer<typeof remoteQuestionKindSchema>;

export const remoteStructuredOptionSchema = z
  .object({
    value: z.string().min(1).max(200),
    label: shortText(200),
    description: shortText(300).optional(),
  })
  .strict();
export type RemoteStructuredOption = z.infer<typeof remoteStructuredOptionSchema>;

export const remoteStructuredQuestionSchema = z
  .object({
    header: shortText(120),
    question: z.string().min(1).max(600),
    multiSelect: z.boolean().optional(),
    options: z.array(remoteStructuredOptionSchema).min(1).max(REMOTE_CONTROL_MAX_STRUCTURED_OPTIONS),
  })
  .strict();
export type RemoteStructuredQuestion = z.infer<typeof remoteStructuredQuestionSchema>;

/** Validated option selections submitted by a paired device for a structured question form. */
export const remoteStructuredAnswersSchema = z
  .record(
    z.string().min(1).max(600),
    z.array(z.string().min(1).max(200)).min(1).max(REMOTE_CONTROL_MAX_STRUCTURED_OPTIONS),
  )
  .refine(
    (answers) => {
      const count = Object.keys(answers).length;
      return count >= 1 && count <= REMOTE_CONTROL_MAX_STRUCTURED_QUESTIONS;
    },
    { message: "answers must include between 1 and 12 questions" },
  );
export type RemoteStructuredAnswers = z.infer<typeof remoteStructuredAnswersSchema>;
