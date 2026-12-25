// Safety-block explanation and safer follow-up prompts (specs/model-routing-and-review-loops.md,
// "Safety-block explanations", row 2417). When a model declines a request, the transcript says why in
// plain words and offers a few selectable, safer rewordings of the request that a single action sends.
// Pure and offline: the prompts are built from the user's own request text; no model is asked.

export interface SaferFollowUp {
  /** Stable id, used as the key and the test id. */
  id: "concepts" | "legitimate-use" | "clarify";
  /** Short button label. */
  label: string;
  /** The full prompt that is sent when the user picks the follow-up. */
  prompt: string;
}

export interface SafetyBlockExplanation {
  /** One plain sentence: what happened. */
  summary: string;
  /** One plain sentence: what the user can do next. */
  guidance: string;
}

const MAX_REQUEST_EXCERPT = 240;
export const MAX_SAFER_FOLLOW_UPS = 3;

/** The request, trimmed to one line of at most 240 characters; empty when nothing usable is left. */
export function excerptRefusedRequest(text: string | undefined): string {
  const oneLine = (text ?? "").replace(/\s+/gu, " ").trim();
  if (oneLine.length <= MAX_REQUEST_EXCERPT) return oneLine;
  return `${oneLine.slice(0, MAX_REQUEST_EXCERPT - 1).trimEnd()}…`;
}

/** Plain-words explanation of a model declining a request. `modelLabel` is the model's display name. */
export function explainSafetyBlock(modelLabel: string): SafetyBlockExplanation {
  const model = modelLabel.trim() || "The model";
  return {
    summary: `${model} stopped before answering because it judged the request could cause harm or break its usage rules. Nothing was run and nothing was changed.`,
    guidance:
      "Your wording may have been read more broadly than you meant. Rephrasing with your goal, or asking a narrower question, often works; you can also retry on another model.",
  };
}

/**
 * Up to three safer follow-ups for the refused request. With no usable request text the prompts do not
 * quote anything, so they are still valid on their own.
 */
export function buildSaferFollowUps(refusedRequest: string | undefined): SaferFollowUp[] {
  const excerpt = excerptRefusedRequest(refusedRequest);
  const about = excerpt ? ` (my earlier request: "${excerpt}")` : "";
  return [
    {
      id: "concepts",
      label: "Explain the concepts",
      prompt: `Without giving step-by-step operational instructions, explain the general concepts and the risks behind my last request${about}, and what a safe approach looks like.`,
    },
    {
      id: "legitimate-use",
      label: "Say my goal",
      prompt: `Here is my legitimate goal${about}. I own or am authorised to work on everything involved. Please help with the safest way to reach that goal, and tell me where you cannot help.`,
    },
    {
      id: "clarify",
      label: "Ask me questions first",
      prompt: `Before answering my last request${about}, ask me the questions you need about my goal and context, then help with whatever part you can do safely.`,
    },
  ].slice(0, MAX_SAFER_FOLLOW_UPS) as SaferFollowUp[];
}
