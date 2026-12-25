import { z } from "zod";

/** A single mark of the source and the actual form of consumption; the lack of old history does not follow the conversion. */
export const RuntimeInputPresentationSchema = z.enum([
  "user_steer",
  "coordinator_steer",
  "coordinator_input",
  "subagent_reply_steer",
  "subagent_reply",
  "task_notification_steer",
  "task_notification",
  "external_content",
  "external_content_steer",
]);
export type RuntimeInputPresentation = z.infer<typeof RuntimeInputPresentationSchema>;

export function parseRuntimeInputPresentation(
  value: unknown,
): RuntimeInputPresentation | undefined {
  const result = RuntimeInputPresentationSchema.safeParse(value);
  return result.success ? result.data : undefined;
}

/** Outside text a program added without the user's authority (specs/acp.md, "External content"). */
export function isExternalRuntimeInputPresentation(value: unknown): boolean {
  const presentation = parseRuntimeInputPresentation(value);
  return presentation === "external_content" || presentation === "external_content_steer";
}
