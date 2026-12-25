import { repairJsonFencedAnswer } from "./interactiveAnswerRepair.js";
import { parseInteractiveAnswer, type AnswerComponent } from "./interactiveAnswer.js";

const JSON_FENCE = /(?:^|\n) {0,3}(`{3,}|~{3,})jsonl?[ \t]*\n([\s\S]*?)\n {0,3}\1[ \t]*(?=\n|$)/giu;

/**
 * Same fence shape recognized by the Markdown renderer, including a closed `json` fence whose
 * records the strict parser accepts (specs/intelligent-answers.md, "Cards in a json fence"). This
 * selects presentation only and grants no parsing authority.
 */
export function hasInteractiveAnswerFence(text: string): boolean {
  if (/(?:^|\n) {0,3}(?:`{3,}|~{3,})orvlet-ui\s*(?:\n|$)/i.test(text)) return true;
  if (!/(?:`{3,}|~{3,})jsonl?[ \t]*\n/iu.test(text)) return false;
  for (const match of text.matchAll(JSON_FENCE)) if (repairJsonFencedAnswer(match[2]!) !== null) return true;
  return false;
}

/** Presentation refinements must not discard an in-progress local answer interaction. */
export function answerInteractionKey(scopeKey: string, component: AnswerComponent): string {
  const definition = Object.fromEntries(Object.entries(component).filter(([key]) => key !== "title" && key !== "summary"));
  return JSON.stringify([scopeKey, definition]);
}

/**
 * A revised card keeps the user's values for components of the same type and id as the previous
 * version. Idempotent: it copies only into keys without state, and reads re-validate every value.
 */
export function inheritAnswerInteractions(
  owner: { inherit(toKey: string, fromKey: string): void },
  scopeKey: string,
  components: readonly AnswerComponent[],
  previousSource: string,
): void {
  const earlier = parseInteractiveAnswer(previousSource).components;
  for (const component of components) {
    const match = earlier.find((candidate) => candidate.type === component.type && candidate.id === component.id);
    if (match) owner.inherit(answerInteractionKey(scopeKey, component), answerInteractionKey(scopeKey, match));
  }
}
