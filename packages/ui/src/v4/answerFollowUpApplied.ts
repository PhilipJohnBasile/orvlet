// Answer follow-up applied flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only reads the
// follow-up result; no pane state is written.
export interface AnswerFollowUpAppliedInput {
  answerFollowUp: { applied: (requestId: number) => void };
}

export function resolveAnswerFollowUpApplied({ answerFollowUp }: AnswerFollowUpAppliedInput) {
  const answerFollowUpApplied = answerFollowUp.applied;
  return { answerFollowUpApplied };
}
