// Row 1967 (specs/tool-approvals.md, "Approvals bound to the exact action"): every v4 answer path
// (panel, voice, notification, remote control) answers a permission with the digest of the action
// the interaction presented. The panel sends it explicitly; a path that cannot still gets the
// registered request's digest rather than answering without one.

/** The shape this needs; kept structural so the registry's module does not import back into it. */
export interface AnswerCarryingContent {
  content?: Record<string, unknown>;
}

/** The answer with `content.actionDigest` set, unless it already carries one or none is registered. */
export function answerWithActionDigest<T extends object>(
  answer: T,
  actionDigest: string | undefined,
): T {
  const content = (answer as AnswerCarryingContent).content;
  if (!actionDigest || content?.actionDigest !== undefined) return answer;
  return { ...answer, content: { ...content, actionDigest } } as T;
}
