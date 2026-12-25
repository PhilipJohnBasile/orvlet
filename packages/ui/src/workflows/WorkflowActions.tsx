// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { key, signalEntry } from "@orvlet/shared/server-workflows";
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "../components/ui/button.js";
import { Input } from "../components/ui/input.js";
import { Textarea } from "../components/ui/textarea.js";
import type { ServerWorkflowWorkbenchProps, WorkflowRun } from "./workbenchTypes.js";

function readJson(fields: FormData, name: string) {
  try {
    return signalEntry.shape.payload.parse(JSON.parse(String(fields.get(name))));
  } catch {
    return undefined;
  }
}

export function WorkflowActionForm({
  children,
  submitLabel,
  invalidMessage,
  rejectedMessage,
  successMessage,
  submit,
}: {
  children: ReactNode;
  submitLabel: string;
  invalidMessage: string;
  rejectedMessage: string;
  successMessage: string;
  submit: (fields: FormData) => Promise<void> | undefined;
}) {
  const inFlight = useRef(false);
  const [pending, setPending] = useState(false);
  const [feedback, setFeedback] = useState<{ message: string; error?: boolean }>();
  const feedbackId = useId();

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (inFlight.current) return;
    const form = event.currentTarget;
    inFlight.current = true;
    setFeedback(undefined);
    try {
      const request = submit(new FormData(form));
      if (!request) {
        setFeedback({ message: invalidMessage, error: true });
        return;
      }
      setPending(true);
      await request;
      form.reset();
      setFeedback({ message: successMessage });
    } catch {
      setFeedback({ message: rejectedMessage, error: true });
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }

  return (
    <form aria-label={submitLabel} aria-describedby={feedback ? feedbackId : undefined} onSubmit={handleSubmit}>
      <fieldset disabled={pending} className="min-w-0 space-y-2">
        {children}
        <Button type="submit" size="sm" variant="outline">{submitLabel}</Button>
      </fieldset>
      {feedback && (
        <p id={feedbackId} role={feedback.error ? "alert" : "status"} className="mt-2 text-ui-sm">
          {feedback.message}
        </p>
      )}
    </form>
  );
}

export function WorkflowQuestionAction({
  run,
  onAnswerQuestion,
}: { run: WorkflowRun; onAnswerQuestion: ServerWorkflowWorkbenchProps["onAnswerQuestion"] }) {
  const { questionId, question } = run;
  if (run.status !== "waiting_question" || questionId === undefined || question === undefined) return null;

  return (
    <div className="space-y-2 border-t border-border pt-3">
      <h3 className="font-medium">Pending question</h3>
      <p className="break-words">{question}</p>
      <WorkflowActionForm
        key={questionId}
        submitLabel="Send answer"
        invalidMessage="Enter a valid JSON answer."
        rejectedMessage="The workflow could not accept the answer."
        successMessage="Answer sent."
        submit={(fields) => {
          const answer = readJson(fields, "answer");
          if (answer !== undefined) return onAnswerQuestion({ workspaceKey: run.workspaceKey, runId: run.id, questionId, answer });
        }}
      >
        <label className="block space-y-1">
          <span>Answer (JSON)</span>
          <Textarea name="answer" required />
        </label>
      </WorkflowActionForm>
    </div>
  );
}

export function WorkflowSignalAction({
  workspaceKey,
  waitingChannel,
  onSignal,
}: {
  workspaceKey: string;
  waitingChannel: string | undefined;
  onSignal: ServerWorkflowWorkbenchProps["onSignal"];
}) {
  return (
    <WorkflowActionForm
      key={waitingChannel}
      submitLabel="Send signal"
      invalidMessage="Enter a channel, deduplication key and valid JSON payload."
      rejectedMessage="The workflow could not accept the signal."
      successMessage="Signal accepted."
      submit={(fields) => {
        const channel = key.safeParse(fields.get("channel"));
        const signalKey = key.safeParse(fields.get("signalKey"));
        const payload = readJson(fields, "payload");
        if (channel.success && signalKey.success && payload !== undefined) {
          return onSignal({ workspaceKey, channel: channel.data, signalKey: signalKey.data, payload });
        }
      }}
    >
      <label className="block space-y-1">
        <span>Channel</span>
        <Input name="channel" defaultValue={waitingChannel} required maxLength={512} />
      </label>
      <label className="block space-y-1">
        <span>Deduplication key</span>
        <Input name="signalKey" required maxLength={512} />
      </label>
      <label className="block space-y-1">
        <span>Payload (JSON)</span>
        <Textarea name="payload" required />
      </label>
    </WorkflowActionForm>
  );
}
