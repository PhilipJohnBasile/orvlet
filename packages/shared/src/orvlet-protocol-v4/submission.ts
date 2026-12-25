import { z } from "zod";

/** Composer can explicitly submit Agent mode; auto is a runtime-internal state, not submitted by users. */
export const submissionModeSchema = z.enum(["build", "edit", "plan", "yolo", "turbo"]);
export type SubmissionMode = z.infer<typeof submissionModeSchema>;
