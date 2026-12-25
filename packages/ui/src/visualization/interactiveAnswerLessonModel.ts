import { z } from "zod";
import { answerComponentBase as base, answerId as id, answerLabel as label } from "./interactiveAnswerPrimitives.js";

// Guided lesson cards (specs/guided-study.md, "Lesson cards"). A lesson is a short branching set of
// questions: the learner checks an answer, opens hints one at a time, and can reveal the answer only
// after every hint. Everything happens in this view; nothing is sent to the model.

export const LESSON_MAX_STEPS = 12;
export const LESSON_MAX_HINTS = 4;
export const LESSON_MAX_HISTORY = 50;
const text = z.string().max(2_000);
const hint = z.string().trim().min(1).max(500);

const lessonStepSchema = z.strictObject({
  id,
  question: text.pipe(z.string().trim().min(1)),
  options: z.array(label).min(2).max(8),
  answer: z.number().int().min(0),
  hints: z.array(hint).min(1).max(LESSON_MAX_HINTS),
  explanation: text.pipe(z.string().trim().min(1)),
  next: z.strictObject({ correct: id.optional(), wrong: id.optional() }).optional(),
});

export const lessonComponentSchema = z
  .strictObject({
    ...base,
    type: z.literal("lesson"),
    steps: z.array(lessonStepSchema).min(1).max(LESSON_MAX_STEPS),
  })
  .superRefine((value, context) => {
    const ids = new Set<string>();
    for (const [index, step] of value.steps.entries()) {
      if (ids.has(step.id)) context.addIssue({ code: "custom", path: ["steps", index, "id"], message: "Duplicate step ID." });
      ids.add(step.id);
      if (step.answer >= step.options.length)
        context.addIssue({ code: "custom", path: ["steps", index, "answer"], message: "The answer must identify an option." });
    }
    for (const [index, step] of value.steps.entries()) {
      for (const branch of ["correct", "wrong"] as const) {
        const target = step.next?.[branch];
        if (target === undefined) continue;
        if (!ids.has(target))
          context.addIssue({ code: "custom", path: ["steps", index, "next", branch], message: "A branch names no step." });
        else if (target === step.id)
          context.addIssue({ code: "custom", path: ["steps", index, "next", branch], message: "A branch cannot return to its own step." });
      }
    }
  });

export type LessonComponent = z.infer<typeof lessonComponentSchema>;
export type LessonStep = LessonComponent["steps"][number];
export type LessonOutcome = "correct" | "revealed";

export interface LessonState {
  /** The current step; absent means the first. */
  step?: string;
  choice?: number | null;
  /** Wrong answers checked on this step. */
  misses?: number;
  /** Hints opened on this step. */
  hints?: number;
  /** Set once the step is answered correctly or revealed. */
  outcome?: LessonOutcome | null;
  /** Settled steps in order; "missed" is a step left for its easier branch before it was settled. */
  history?: Array<{ step: string; outcome: LessonOutcome | "missed"; misses: number; hints: number }>;
  done?: boolean;
}

/** The state as the record allows it: unknown steps, choices and counts fall back to a fresh step. */
export function normalizeLessonState(component: LessonComponent, state: LessonState | undefined): Required<LessonState> {
  const step = component.steps.find((entry) => entry.id === state?.step) ?? component.steps[0]!;
  const choice = typeof state?.choice === "number" && state.choice >= 0 && state.choice < step.options.length ? state.choice : null;
  const known = new Set(component.steps.map((entry) => entry.id));
  return {
    step: step.id,
    choice,
    misses: Math.max(0, Math.min(99, Math.floor(state?.misses ?? 0))),
    hints: Math.max(0, Math.min(step.hints.length, Math.floor(state?.hints ?? 0))),
    outcome: state?.outcome === "correct" || state?.outcome === "revealed" ? state.outcome : null,
    history: (state?.history ?? []).filter((entry) => known.has(entry.step)).slice(-LESSON_MAX_HISTORY),
    done: state?.done === true,
  };
}

export function lessonStep(component: LessonComponent, state: Required<LessonState>): LessonStep {
  return component.steps.find((entry) => entry.id === state.step) ?? component.steps[0]!;
}

export type LessonAction =
  | { kind: "choose"; option: number }
  | { kind: "check" }
  | { kind: "hint" }
  | { kind: "reveal" }
  | { kind: "continue" }
  | { kind: "restart" };

/** Whether the learner may reveal the answer: only after every hint, before the step is settled. */
export function lessonCanReveal(component: LessonComponent, state: Required<LessonState>): boolean {
  return state.outcome === null && state.hints >= lessonStep(component, state).hints.length;
}

/** Where Continue leads: the authored branch, else the following step, else the end. */
export function lessonNextStep(component: LessonComponent, state: Required<LessonState>): string | null {
  const step = lessonStep(component, state);
  const branch = state.outcome === "correct" ? step.next?.correct : step.next?.wrong;
  if (branch) return branch;
  const index = component.steps.findIndex((entry) => entry.id === step.id);
  return component.steps[index + 1]?.id ?? null;
}

/** Whether a missed (not yet settled) step offers its easier branch. */
export function lessonReviewStep(component: LessonComponent, state: Required<LessonState>): string | null {
  return state.outcome === null && state.misses > 0 ? lessonStep(component, state).next?.wrong ?? null : null;
}

export function applyLessonAction(
  component: LessonComponent,
  current: LessonState | undefined,
  action: LessonAction,
): LessonState {
  const state = normalizeLessonState(component, current);
  const step = lessonStep(component, state);
  const fresh = (stepId: string, history = state.history): LessonState => ({
    step: stepId,
    choice: null,
    misses: 0,
    hints: 0,
    outcome: null,
    history: history.slice(-LESSON_MAX_HISTORY),
    done: false,
  });
  if (action.kind === "restart") return fresh(component.steps[0]!.id, []);
  if (state.done) return state;
  switch (action.kind) {
    case "choose":
      if (state.outcome !== null || action.option < 0 || action.option >= step.options.length) return state;
      return { ...state, choice: action.option };
    case "check":
      if (state.outcome !== null || state.choice === null) return state;
      return state.choice === step.answer ? { ...state, outcome: "correct" } : { ...state, misses: state.misses + 1, choice: null };
    case "hint":
      if (state.outcome !== null || state.hints >= step.hints.length) return state;
      return { ...state, hints: state.hints + 1 };
    case "reveal":
      if (!lessonCanReveal(component, state)) return state;
      return { ...state, outcome: "revealed", choice: step.answer };
    case "continue": {
      // A missed step may move on to its easier branch before it is settled.
      const review = lessonReviewStep(component, state);
      if (state.outcome === null && !review) return state;
      const history = [
        ...state.history,
        { step: step.id, outcome: state.outcome ?? ("missed" as const), misses: state.misses, hints: state.hints },
      ];
      const next = state.outcome === null ? review : lessonNextStep(component, state);
      if (!next) return { ...state, history: history.slice(-LESSON_MAX_HISTORY), done: true };
      return fresh(next, history);
    }
  }
}

/** The end-of-lesson tally shown on the card. */
export function lessonSummary(state: Required<LessonState>): { firstTry: number; withHelp: number; revealed: number } {
  let firstTry = 0;
  let withHelp = 0;
  let revealed = 0;
  for (const entry of state.history) {
    if (entry.outcome !== "correct") revealed++;
    else if (entry.misses === 0 && entry.hints === 0) firstTry++;
    else withHelp++;
  }
  return { firstTry, withHelp, revealed };
}
