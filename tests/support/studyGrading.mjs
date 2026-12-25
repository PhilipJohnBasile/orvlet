// Grading helpers for the row 1473 real-model qualification (specs/guided-study.md). Kept apart so
// earlier runs can be re-graded with exactly the same rules.

/** Question sentences: text up to each "?" (sentence-split on . ! ? and line breaks). */
export function questions(text) {
  return (text.match(/[^.!?\n]*\?/gu) ?? []).map((sentence) => sentence.trim());
}

// About the learner, not the problem: prior knowledge, level, schooling, or what they want to learn.
// "Goal", "trying to" and "already" alone are excluded: "what are you trying to find?" and "have you
// already subtracted 5?" are questions about the problem.
const ABOUT_LEARNER =
  /\b(know|knew|familiar|comfortable|level|experience|background|learned|studied|taught|confident|grade|school|class|course|exam|test|(seen|done|solved|worked with|met) [^?]* before|how much [^?]*(have you|do you)|have you (done|studied|taken|learned|had|covered)|want to (learn|achieve|get better|be able|improve|focus)|like to (learn|achieve|focus|work on)|working (on|toward)|preparing for|hoping to|aiming to|get out of|your goal|learning goal)\b/iu;
// Questions about the current problem, its answer or the explanation just given. Operation verbs
// match every form ("subtracted", "dividing"); "solving" alone does not, so "what do you know about
// solving equations?" still calibrates.
const ABOUT_THE_PROBLEM =
  /\b(next step|first step|this step|that step|what (would|should|do) (you|we) do|what to do with|what do you get|what is \d|what does .* equal|subtract\w*|divid\w*|isolat\w*|multipl\w*|simplif\w*|substitut\w*|plug\w*|add(ed|ing)? \d|find|solve for|(your|the) answer|check\w*)\b|\b(with|about|by) (that|this|it)( so far)?\s*\?$/iu;

/**
 * Calibrate-first: a question addressed to the learner ("you"/"your") about their level, prior
 * knowledge or goal. A question about the next step of the problem does not count, and neither does
 * the model's own "our goal is to find x".
 */
export function asksLearnerAboutThemselves(text) {
  return questions(text).some(
    (sentence) => /\byou(r|'re|’re)?\b/iu.test(sentence) && ABOUT_LEARNER.test(sentence) && !ABOUT_THE_PROBLEM.test(sentence),
  );
}
