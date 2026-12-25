// Library model kinds as badge labels (row 2485).
/** What a library model is for: shown as a badge so embedding models are told apart from chat models. */
export function modelKindLabel(kind: string): string {
  switch (kind) {
    case "chat":
      return "Chat";
    case "embedding":
      return "Embedding";
    case "image":
      return "Image";
    case "image-control":
      return "Image control";
    case "unsupported":
      return "Not supported";
    default:
      return kind;
  }
}

/** Chat models also answer typed decisions (yes/no and closed-choice questions with a confidence) through the engine's /v1/decisions route (specs/orvlet-engine-decisions.md). */
export function modelAnswersDecisions(kind: string): boolean {
  return kind === "chat";
}

export const DECISION_BADGE_TITLE = "Answers yes/no and choice questions with a confidence, through /v1/decisions";
