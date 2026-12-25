import { useCallback } from "react";
import { Button } from "@/components/ui/button.js";
import { useAnswerInteractionState } from "./InteractiveAnswerState.js";
import {
  applyLessonAction,
  lessonCanReveal,
  lessonNextStep,
  lessonReviewStep,
  lessonStep,
  lessonSummary,
  normalizeLessonState,
  type LessonAction,
  type LessonComponent,
} from "./interactiveAnswerLessonModel.js";

// Guided lesson card (specs/guided-study.md, "Lesson cards"). Local only: no model, platform or
// network call happens on any click.

export function AnswerLesson({ component, stateKey }: { component: LessonComponent; stateKey: string }) {
  const [interaction, update] = useAnswerInteractionState(stateKey);
  const state = normalizeLessonState(component, interaction.lesson);
  const act = useCallback(
    (action: LessonAction) =>
      update((current) => ({ ...current, lesson: applyLessonAction(component, current.lesson, action) })),
    [component, update],
  );
  const position = component.steps.findIndex((entry) => entry.id === state.step) + 1;

  if (state.done) {
    const summary = lessonSummary(state);
    return (
      <div className="flex flex-col gap-3" data-lesson-done="true">
        <p className="text-ui-base font-medium" role="status">
          Lesson complete.
        </p>
        <ul className="list-disc space-y-1 pl-4 text-ui-caption">
          <li>Right on the first try: {summary.firstTry}</li>
          <li>Right after a hint or another try: {summary.withHelp}</li>
          <li>Answer revealed or easier step taken: {summary.revealed}</li>
        </ul>
        <p className="text-ui-xs text-foreground-subtle">Your answers stay in this view. Tell your tutor how it went.</p>
        <div>
          <Button variant="outline" size="sm" onClick={() => act({ kind: "restart" })}>
            Start again
          </Button>
        </div>
      </div>
    );
  }

  const step = lessonStep(component, state);
  const settled = state.outcome !== null;
  const review = lessonReviewStep(component, state);
  const next = settled ? lessonNextStep(component, state) : null;
  const canReveal = lessonCanReveal(component, state);
  return (
    <div className="flex flex-col gap-3" data-lesson-step={step.id} data-lesson-outcome={state.outcome ?? "open"}>
      <p className="text-ui-xs text-foreground-subtle">
        Question {position} of {component.steps.length}
      </p>
      <p className="whitespace-pre-wrap text-ui-base">{step.question}</p>
      <div className="flex flex-wrap gap-2" role="group" aria-label={`Answers for question ${position}`}>
        {step.options.map((option, index) => {
          const isAnswer = settled && index === step.answer;
          return (
            <Button
              key={index}
              variant={state.choice === index || isAnswer ? "secondary" : "outline"}
              size="sm"
              className="h-auto whitespace-normal text-left"
              aria-pressed={state.choice === index}
              disabled={settled}
              data-lesson-option={index}
              onClick={() => act({ kind: "choose", option: index })}
            >
              {option}
            </Button>
          );
        })}
      </div>
      <div className="flex flex-wrap items-center gap-2">
        {!settled ? (
          <>
            <Button size="sm" disabled={state.choice === null} onClick={() => act({ kind: "check" })}>
              Check answer
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={state.hints >= step.hints.length}
              onClick={() => act({ kind: "hint" })}
            >
              {state.hints === 0 ? "Show a hint" : `Next hint (${state.hints} of ${step.hints.length})`}
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={!canReveal}
              title={canReveal ? undefined : "Open every hint first"}
              onClick={() => act({ kind: "reveal" })}
            >
              Reveal answer
            </Button>
            {review ? (
              <Button variant="ghost" size="sm" onClick={() => act({ kind: "continue" })}>
                Try an easier question
              </Button>
            ) : null}
          </>
        ) : (
          <Button size="sm" onClick={() => act({ kind: "continue" })}>
            {next ? "Continue" : "Finish lesson"}
          </Button>
        )}
      </div>
      {state.hints > 0 ? (
        <ol className="list-decimal space-y-1 pl-5 text-ui-caption" aria-label="Hints">
          {step.hints.slice(0, state.hints).map((hint, index) => (
            <li className="whitespace-pre-wrap break-words" key={index}>
              {hint}
            </li>
          ))}
        </ol>
      ) : null}
      <div aria-live="polite" aria-atomic="true">
        {state.outcome === "correct" ? (
          <p className="whitespace-pre-wrap text-ui-caption" role="status">
            <strong>Correct. </strong>
            {step.explanation}
          </p>
        ) : state.outcome === "revealed" ? (
          <p className="whitespace-pre-wrap text-ui-caption" role="status">
            <strong>Answer: {step.options[step.answer]}. </strong>
            {step.explanation}
          </p>
        ) : state.misses > 0 ? (
          <p className="text-ui-caption" role="status">
            <strong>Not yet.</strong> {state.hints < step.hints.length ? "Try again or open a hint." : "Try again, or reveal the answer."}
          </p>
        ) : null}
      </div>
    </div>
  );
}
