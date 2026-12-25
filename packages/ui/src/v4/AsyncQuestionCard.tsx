import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  asyncQuestionInputSchema,
  type AsyncQuestionAnswer,
  type CommandAck,
  type ToolCallRow,
} from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { buildReview, whyLine } from "@/v4/questionWizard.js";
export interface AsyncQuestionActions {
  submit: (answer: AsyncQuestionAnswer, text: string) => Promise<CommandAck>;
  read: (answer: AsyncQuestionAnswer) => Promise<CommandAck | "unknown">;
}
function noteSuffix(notes: Record<string, string> | undefined): string {
  const entries = Object.entries(notes ?? {}).filter(([, note]) => note.trim());
  return entries.length === 0
    ? ""
    : ` (notes: ${entries.map(([option, note]) => `${option}: ${note.trim()}`).join("; ")})`;
}

function AsyncQuestionCardImpl({
  row,
  actions,
  identity,
}: {
  row: ToolCallRow;
  actions?: AsyncQuestionActions;
  identity: string;
}) {
  const parsed = useMemo(() => asyncQuestionInputSchema.safeParse(row.input), [row.input]);
  const binding = useMemo(
    () =>
      parsed.success && row.assistantResponseId
        ? { messageId: row.assistantResponseId, toolCallId: row.toolCallId, question: parsed.data }
        : undefined,
    [parsed, row.assistantResponseId, row.toolCallId],
  );
  const key = useMemo(
    () => `${identity}:${row.assistantResponseId}:${row.toolCallId}:${JSON.stringify(row.input)}`,
    [identity, row.assistantResponseId, row.input, row.toolCallId],
  );
  const [answers, setAnswers] = useState<Record<number, string[]>>({});
  const [custom, setCustom] = useState<Record<number, string>>({});
  const [notes, setNotes] = useState<Record<number, Record<string, string>>>({});
  const [step, setStep] = useState(0);
  const [state, setState] = useState<
    "checking" | "ready" | "sending" | "accepted" | "failed" | "uncertain"
  >("checking");
  const [error, setError] = useState<string>();
  const epoch = useRef(0);
  const busy = useRef(false);
  const bindingRef = useRef(binding);
  bindingRef.current = binding;
  const read = useCallback(async () => {
    const current = bindingRef.current;
    if (!actions || !current) return;
    const token = epoch.current;
    setState("checking");
    try {
      const receipt = await actions.read(current);
      if (token !== epoch.current) return;
      setState(
        receipt === "unknown"
          ? "ready"
          : receipt.status === "accepted" || receipt.status === "duplicate"
            ? "accepted"
            : "failed",
      );
      setError(
        receipt !== "unknown" && receipt.status !== "accepted" && receipt.status !== "duplicate"
          ? (receipt.message ?? "The answer was not delivered. Use the composer for a correction.")
          : undefined,
      );
    } catch {
      if (token === epoch.current) {
        setState("uncertain");
        setError("Could not read this question's delivery receipt. Reconnect and check again.");
      }
    }
  }, [actions]);
  useEffect(() => {
    epoch.current++;
    busy.current = false;
    setAnswers({});
    setCustom({});
    setNotes({});
    setStep(0);
    setError(undefined);
    void read();
    return () => {
      epoch.current++;
    };
  }, [key, read]);
  if (!parsed.success) return <p className="text-ui-sm">Question unavailable.</p>;
  const editable = Boolean(actions && binding && row.status === "success" && state === "ready");
  const ready = parsed.data.questions.every(
    (_, index) => (answers[index]?.length ?? 0) > 0 || custom[index]?.trim(),
  );
  const multi = parsed.data.questions.length > 1;
  const onReview = multi && step >= parsed.data.questions.length;
  const wizardQuestions = parsed.data.questions.map((q) => ({
    header: q.header,
    question: q.question,
    options: q.options,
  }));
  const wizardAnswers = parsed.data.questions.map((_, i) => ({
    selected: answers[i] ?? [],
    custom: custom[i],
    notes: notes[i],
  }));
  const currentAnswered =
    (answers[step]?.length ?? 0) > 0 || Boolean(custom[step]?.trim());
  const submit = async () => {
    if (!actions || !binding || !editable || !ready || busy.current) return;
    busy.current = true;
    const token = epoch.current;
    setState("sending");
    setError(undefined);
    const text = binding.question.questions
      .map(
        (question, index) =>
          `Answer to question ${binding.toolCallId} ("${question.header}"): ${[...(answers[index] ?? []), custom[index]?.trim()].filter(Boolean).join(", ")}${noteSuffix(notes[index])}`,
      )
      .join("\n");
    try {
      const ack = await actions.submit(binding, text);
      if (token !== epoch.current) return;
      if (ack.status === "accepted" || ack.status === "duplicate") setState("accepted");
      else {
        setState("failed");
        setError(
          ack.message ??
            "The answer was not accepted. Reload the task or send a correction through the composer.",
        );
      }
    } catch {
      if (token === epoch.current) {
        setState("uncertain");
        setError("Delivery is uncertain. Check its receipt before trying again.");
      }
    } finally {
      if (token === epoch.current) busy.current = false;
    }
  };
  return (
    <section
      className="space-y-3 rounded-lg border border-border p-3"
      aria-label="Question for you"
    >
      <h3 className="text-ui-base font-medium">Question for you</h3>
      {onReview ? (
        <ol className="space-y-2" aria-label="Review answers">
          {buildReview(wizardQuestions, { step, answers: wizardAnswers }).map((entry, index) => (
            <li key={index} className="text-ui-base">
              <p className="font-medium">{entry.question}</p>
              <p className="text-foreground-subtle">
                {entry.answers.length > 0 ? entry.answers.join(", ") : "No answer"}
              </p>
              {entry.notes.map((note) => (
                <p key={note.option} className="text-ui-sm text-foreground-subtle">
                  Note on {note.option}: {note.note}
                </p>
              ))}
            </li>
          ))}
        </ol>
      ) : null}
      {parsed.data.questions.map((question, index) =>
        onReview || (multi && index !== step) ? null : (
        <fieldset key={index} className="space-y-2" disabled={!editable}>
          <legend className="text-ui-base">{question.question}</legend>
          <div className="flex flex-wrap gap-2">
            {question.options.map((option) => (
              <Button
                key={option.label}
                type="button"
                variant={answers[index]?.includes(option.label) ? "secondary" : "outline"}
                aria-pressed={answers[index]?.includes(option.label) ?? false}
                onClick={() => {
                  if (!question.multiSelect)
                    setCustom((previous) => ({ ...previous, [index]: "" }));
                  setAnswers((previous) => ({
                    ...previous,
                    [index]: question.multiSelect
                      ? previous[index]?.includes(option.label)
                        ? previous[index]!.filter((value) => value !== option.label)
                        : [...(previous[index] ?? []), option.label]
                      : [option.label],
                  }));
                }}
                title={option.description}
              >
                {option.label}
              </Button>
            ))}
          </div>
          {question.options.map((option) => {
            const why = whyLine({ ...option });
            return why ? (
              <p key={`why-${option.label}`} className="text-ui-sm text-foreground-subtle">
                {option.label} — {why}
              </p>
            ) : null;
          })}
          {question.options
            .filter((option) => answers[index]?.includes(option.label))
            .map((option) => (
              <Input
                key={`note-${option.label}`}
                aria-label={`Note on ${option.label}`}
                value={notes[index]?.[option.label] ?? ""}
                onChange={(event) =>
                  setNotes((previous) => ({
                    ...previous,
                    [index]: { ...previous[index], [option.label]: event.target.value },
                  }))
                }
                placeholder={`Note on ${option.label} (optional)`}
              />
            ))}
          {actions && (
            <Input
              aria-label={`Other answer: ${question.header}`}
              value={custom[index] ?? ""}
              onChange={(event) => {
                setCustom((previous) => ({ ...previous, [index]: event.target.value }));
                if (!question.multiSelect) setAnswers((previous) => ({ ...previous, [index]: [] }));
              }}
              placeholder="Other answer"
            />
          )}
        </fieldset>
        ),
      )}
      {actions && row.status === "success" && multi && !onReview && (
        <Button
          type="button"
          disabled={!editable || !currentAnswered}
          onClick={() => setStep((previous) => previous + 1)}
        >
          Next
        </Button>
      )}
      {actions && row.status === "success" && onReview && (
        <Button type="button" variant="outline" onClick={() => setStep(0)}>
          Back to questions
        </Button>
      )}
      {actions && row.status === "success" && (!multi || onReview) && (
        <Button
          disabled={!editable || !ready}
          onClick={() => {
            void submit();
          }}
        >
          {state === "accepted"
            ? "Answer submitted"
            : state === "sending"
              ? "Sending…"
              : state === "checking"
                ? "Checking receipt…"
                : "Send answer"}
        </Button>
      )}
      {error && (
        <p role="alert" className="text-ui-sm text-destructive">
          {error}
        </p>
      )}
      {actions && state === "uncertain" && (
        <Button
          variant="outline"
          onClick={() => {
            void read();
          }}
        >
          Check delivery
        </Button>
      )}
    </section>
  );
}

export const AsyncQuestionCard = memo(AsyncQuestionCardImpl);
