// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

export interface WizardOption {
  label: string;
  description?: string;
  recommended?: boolean;
  /** Why this option beats the alternatives; shown inline only on the recommended option. */
  why?: string;
}

export interface WizardQuestion {
  header: string;
  question: string;
  options: readonly WizardOption[];
}

export interface WizardAnswer {
  selected: readonly string[];
  custom?: string;
  /** Per-option notes keyed by option label. */
  notes?: Readonly<Record<string, string>>;
}

export interface WizardState {
  /** Index of the current question, or `questions.length` for the Review page. */
  step: number;
  answers: readonly WizardAnswer[];
}

export function isReviewStep(questions: readonly WizardQuestion[], state: WizardState): boolean {
  return questions.length > 1 && state.step >= questions.length;
}

function answered(answer: WizardAnswer | undefined): boolean {
  return Boolean(answer && (answer.selected.length > 0 || answer.custom?.trim()));
}

/** Next is offered on every question page once that question is answered; the Review page has no Next. */
export function canAdvance(questions: readonly WizardQuestion[], state: WizardState): boolean {
  if (questions.length <= 1 || isReviewStep(questions, state)) return false;
  return answered(state.answers[state.step]);
}

/** Submit appears only on the Review page, and only when every question is answered. */
export function canSubmit(questions: readonly WizardQuestion[], state: WizardState): boolean {
  if (questions.length === 1) return answered(state.answers[0]);
  return isReviewStep(questions, state) && questions.every((_, i) => answered(state.answers[i]));
}

export function advance(questions: readonly WizardQuestion[], state: WizardState): WizardState {
  return canAdvance(questions, state) ? { ...state, step: state.step + 1 } : state;
}

/** The Why line is shown only for a recommended option that has an explanation. */
export function whyLine(option: WizardOption): string | null {
  const why = option.why?.trim();
  return option.recommended && why ? `Why: ${why}` : null;
}

export interface ReviewEntry {
  header: string;
  question: string;
  answers: string[];
  notes: { option: string; note: string }[];
}

export function buildReview(
  questions: readonly WizardQuestion[],
  state: WizardState,
): ReviewEntry[] {
  return questions.map((q, i) => {
    const a = state.answers[i];
    const custom = a?.custom?.trim();
    return {
      header: q.header,
      question: q.question,
      answers: [...(a?.selected ?? []), ...(custom ? [custom] : [])],
      notes: Object.entries(a?.notes ?? {})
        .filter(([, note]) => note.trim())
        .map(([option, note]) => ({ option, note: note.trim() })),
    };
  });
}
