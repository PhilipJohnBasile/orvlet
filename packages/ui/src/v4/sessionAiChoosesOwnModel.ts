// Session-AI chooses-own-model flag for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only reads the
// capability flag; no pane state is written.
export interface SessionAiChoosesOwnModelInput {
  sessionAi: { capabilities: { session: { modelSwitch: boolean } } };
}

export function resolveSessionAiChoosesOwnModel({ sessionAi }: SessionAiChoosesOwnModelInput) {
  const sessionAiChoosesOwnModel = !sessionAi.capabilities.session.modelSwitch;
  return { sessionAiChoosesOwnModel };
}
