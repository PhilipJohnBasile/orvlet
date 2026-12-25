// The voice avatar's expression for each spoken sentence (specs/voice-avatar.md, "Expressions").
// Pure. A sentence may begin with a label the model wrote, such as "[happy]"; the label is removed
// before the sentence is spoken. Without one, a small set of text cues chooses the label.

export const AVATAR_EXPRESSIONS = ["neutral", "happy", "concerned", "surprised", "thinking"] as const;
export type AvatarExpression = (typeof AVATAR_EXPRESSIONS)[number];

const TAG = /^\s*\[(neutral|happy|concerned|surprised|thinking)\]\s*/iu;
const CONCERNED = /\b(sorry|unfortunately|error|errors|failed|fails|failing|failure|can't|cannot|couldn't|problem|problems|warning|broken|wrong|denied|refused)\b/iu;
const SURPRISED = /\b(wow|whoa|oh|surprising|surprisingly|unexpected|unexpectedly|amazing)\b/iu;
const HAPPY = /\b(great|glad|good news|done|passed|success|successful|succeeded|congratulations|nice|happy|perfect|excellent|ready|fixed|works)\b/iu;

/** The label the model wrote at the start of the sentence, and the sentence without it. */
export function splitExpressionTag(text: string): { expression: AvatarExpression | null; text: string } {
  const match = TAG.exec(text);
  if (!match) return { expression: null, text };
  return { expression: match[1]!.toLowerCase() as AvatarExpression, text: text.slice(match[0].length) };
}

/** A label from the sentence's own words when the model wrote none. */
export function inferExpression(text: string): AvatarExpression {
  if (CONCERNED.test(text)) return "concerned";
  if (SURPRISED.test(text) && /!/u.test(text)) return "surprised";
  if (HAPPY.test(text)) return "happy";
  if (/\?\s*$/u.test(text)) return "thinking";
  return "neutral";
}

export function sentenceExpression(text: string): { expression: AvatarExpression; source: "model" | "text"; text: string } {
  const tagged = splitExpressionTag(text);
  if (tagged.expression) return { expression: tagged.expression, source: "model", text: tagged.text };
  return { expression: inferExpression(text), source: "text", text };
}
