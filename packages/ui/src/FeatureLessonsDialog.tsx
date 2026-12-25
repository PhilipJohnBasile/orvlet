// Help → Feature lessons (specs/app-ui-refresh-2026-10.md §7, ledger row 1849): short interactive
// walkthroughs with animated demos. Finished lessons are remembered in local storage.
import { useCallback, useState } from "react";
import { CheckIcon } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog.js";
import {
  FEATURE_LESSONS,
  findFeatureLesson,
  readFinishedLessons,
  setLessonFinished,
  writeFinishedLessons,
  type LessonDemoKind,
} from "@/lib/featureLessons.js";

export function LessonDemo({ kind, caption }: { kind: LessonDemoKind; caption: string }) {
  return (
    <figure
      className="flex h-24 flex-col items-center justify-center gap-2 rounded-lg border border-border bg-card p-3"
      data-lesson-demo={kind}
      aria-label={caption}
    >
      <div aria-hidden="true" className="flex w-full max-w-56 flex-col items-stretch gap-1.5 text-ui-sm text-foreground">
        {kind === "typing" || kind === "terminal" ? (
          <div className={`rounded-md border border-border bg-background px-2 py-1 ${kind === "terminal" ? "font-mono" : ""}`}>
            <div className="lesson-demo-type">{kind === "terminal" ? "$ run --background" : "Describe the task…"}</div>
          </div>
        ) : null}
        {kind === "toggle" ? (
          <div className="flex h-6 w-12 items-center rounded-full border border-border bg-background p-0.5">
            <span className="lesson-demo-knob block size-4.5 rounded-full bg-brand" />
          </div>
        ) : null}
        {kind === "list" || kind === "rewind" ? (
          <div className="flex flex-col gap-1">
            {[0, 1, 2].map((index) => (
              <div
                key={index}
                className={`lesson-demo-row h-3 rounded ${kind === "rewind" && index === 1 ? "bg-brand" : "bg-foreground-subtlest/40"}`}
              />
            ))}
          </div>
        ) : null}
        {kind === "bell" ? <span className="lesson-demo-bell mx-auto block text-ui-xl">🔔</span> : null}
      </div>
      <figcaption className="text-center text-ui-xs text-foreground-subtle">{caption}</figcaption>
    </figure>
  );
}

export function FeatureLessonsDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const [finished, setFinished] = useState<string[]>(() => readFinishedLessons());
  const [lessonId, setLessonId] = useState<string | null>(null);
  const [stepIndex, setStepIndex] = useState(0);
  const lesson = lessonId ? findFeatureLesson(lessonId) : undefined;

  const toggleFinished = useCallback((id: string, done: boolean) => {
    setFinished((current) => {
      const next = setLessonFinished(current, id, done);
      writeFinishedLessons(next);
      return next;
    });
  }, []);

  const close = (next: boolean) => {
    if (!next) {
      setLessonId(null);
      setStepIndex(0);
    }
    onOpenChange(next);
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent
        data-testid="feature-lessons-dialog"
        className="flex max-h-[min(80vh,640px)] w-[min(560px,calc(100vw-2rem))] max-w-none flex-col gap-3"
      >
        <DialogTitle className="text-ui-lg font-medium text-foreground">
          {lesson ? lesson.title : "Feature lessons"}
        </DialogTitle>
        <DialogDescription className="text-ui-sm text-foreground-subtle">
          {lesson
            ? lesson.goal
            : `${finished.length} of ${FEATURE_LESSONS.length} lessons finished. Each lesson takes about a minute.`}
        </DialogDescription>
        {lesson ? (
          (() => {
            const step = lesson.steps[stepIndex];
            if (!step) return null;
            const last = stepIndex === lesson.steps.length - 1;
            const isFinished = finished.includes(lesson.id);
            return (
              <div className="flex min-h-0 flex-1 flex-col gap-3" data-testid="feature-lesson-step">
                <p className="text-ui-sm text-foreground-subtle">
                  Step {stepIndex + 1} of {lesson.steps.length}
                </p>
                <h3 className="text-ui-base font-medium text-foreground">{step.title}</h3>
                <p className="text-ui-base text-foreground">{step.instruction}</p>
                <LessonDemo kind={step.demo} caption={step.demoCaption} />
                <div className="flex items-center justify-between gap-2">
                  <Button variant="outline" onClick={() => (stepIndex === 0 ? setLessonId(null) : setStepIndex(stepIndex - 1))}>
                    {stepIndex === 0 ? "All lessons" : "Back"}
                  </Button>
                  {last ? (
                    <Button
                      data-testid="feature-lesson-finish"
                      onClick={() => {
                        toggleFinished(lesson.id, !isFinished);
                        if (!isFinished) setLessonId(null);
                      }}
                    >
                      {isFinished ? "Mark as not finished" : "Mark lesson finished"}
                    </Button>
                  ) : (
                    <Button data-testid="feature-lesson-next" onClick={() => setStepIndex(stepIndex + 1)}>
                      Next
                    </Button>
                  )}
                </div>
              </div>
            );
          })()
        ) : (
          <ul className="min-h-0 flex-1 overflow-y-auto" data-testid="feature-lessons-list">
            {FEATURE_LESSONS.map((entry) => {
              const done = finished.includes(entry.id);
              return (
                <li key={entry.id} className="border-b border-border last:border-b-0">
                  <button
                    type="button"
                    data-lesson-id={entry.id}
                    onClick={() => {
                      setLessonId(entry.id);
                      setStepIndex(0);
                    }}
                    className="flex w-full items-center justify-between gap-3 rounded-md px-2 py-2.5 text-left hover:bg-menu-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-input-border-focused"
                  >
                    <span className="min-w-0">
                      <span className="block text-ui-base text-foreground">{entry.title}</span>
                      <span className="block text-ui-sm text-foreground-subtle">{entry.goal}</span>
                    </span>
                    {done ? (
                      <span className="flex shrink-0 items-center gap-1 text-ui-sm text-success" data-lesson-done="true">
                        <CheckIcon className="size-3.5" aria-hidden="true" />
                        Done
                      </span>
                    ) : (
                      <span className="shrink-0 text-ui-sm text-foreground-subtle">{entry.steps.length} steps</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </DialogContent>
    </Dialog>
  );
}
