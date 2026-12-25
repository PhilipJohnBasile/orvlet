// `session/privacyFilterReveal` (specs/privacy-filter.md, "Interface"): asks the task's agent for the
// original value of a placeholder it minted. The value is shown and never stored by the interface.
import { z } from "zod";

export const PRIVACY_FILTER_REVEAL_METHOD = "session/privacyFilterReveal";

export const privacyFilterRevealParamsSchema = z.strictObject({
  sessionId: z.string().min(1),
  placeholder: z.string().regex(/^\[[A-Z]{2,12}_\d{1,6}\]$/),
});
export type PrivacyFilterRevealParams = z.infer<typeof privacyFilterRevealParamsSchema>;

export const privacyFilterRevealResultSchema = z.object({
  sessionId: z.string(),
  /** Null when the agent no longer holds the mapping (it restarted) or never minted the placeholder. */
  value: z.string().nullable(),
});
export type PrivacyFilterRevealResult = z.infer<typeof privacyFilterRevealResultSchema>;
