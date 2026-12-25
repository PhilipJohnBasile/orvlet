// The steps of a replay up to the current one (specs/session-replay.md). Everything is plain text:
// no Markdown, links, images or action buttons, so nothing in a replay can load or run anything.
import { useEffect, useMemo, useRef, useState } from "react";
import type { SessionReplayDiffFile, SessionReplayStep } from "@orvlet/shared/session-replay";
import { maskSecretsForDisplay, secretDisplayText } from "@orvlet/shared/secret-display-mask";
import { cn } from "@/components/lib/utils.js";
import { describeReplayStep } from "@/replay/sessionReplayPlayer.js";
import { SecretMaskNotice, useSecretReveal } from "@/ToolCallBlocks/secretReveal.js";

/** Counts all visible replay strings that the display detector masks. */
function maskedValueCount(step: SessionReplayStep): number {
  const visibleTexts = [describeReplayStep(step)];
  switch (step.kind) {
    case "user":
      visibleTexts.push(step.text, ...(step.attachments ?? []));
      break;
    case "assistant":
      visibleTexts.push(step.text);
      break;
    case "tool":
      visibleTexts.push(step.input, step.output, step.error ?? "");
      break;
    case "diff":
      for (const file of step.files) visibleTexts.push(file.path, ...file.lines);
      break;
    case "subagent-end":
      visibleTexts.push(step.summary ?? "");
      break;
    case "subagent-start":
      break;
  }
  return [...new Set(visibleTexts.filter(Boolean))].reduce(
    (count, text) => count + maskSecretsForDisplay(text).masked,
    0,
  );
}

function omittedNote(chars: number | undefined): string | null {
  return chars ? `${chars.toLocaleString("en-US")} characters were left out of this replay.` : null;
}

function DiffFile({ file, revealed }: { file: SessionReplayDiffFile; revealed: boolean }) {
  return (
    <div className="rounded-lg border border-border">
      <div className="flex items-center gap-2 border-b border-border px-2 py-1 text-ui-sm text-foreground-subtle">
        <span className="truncate font-mono text-foreground">
          {secretDisplayText(file.path, revealed)}
        </span>
        <span className="text-diff-added">+{file.additions}</span>
        <span className="text-diff-removed">−{file.deletions}</span>
      </div>
      <pre className="max-h-80 overflow-auto px-2 py-1 font-mono text-ui-sm leading-5">
        {file.lines.map((line, index) => (
          <div
            key={index}
            className={cn(
              "whitespace-pre-wrap break-all",
              line.startsWith("+") && "bg-diff-added text-diff-added-foreground",
              line.startsWith("-") && "bg-diff-removed text-diff-removed-foreground",
              line.startsWith("@@") && "text-foreground-subtle",
            )}
          >
            {secretDisplayText(line, revealed)}
          </div>
        ))}
      </pre>
      {file.omittedLines ? (
        <div className="px-2 py-1 text-ui-xs text-foreground-subtlest">{file.omittedLines} more lines not shown.</div>
      ) : null}
    </div>
  );
}

function StepBody({ step, revealed }: { step: SessionReplayStep; revealed: boolean }) {
  switch (step.kind) {
    case "user":
      return (
        <div className="space-y-1">
          <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">
            {secretDisplayText(step.text, revealed)}
          </p>
          {step.attachments?.length ? (
            <p className="text-ui-sm text-foreground-subtle">
              Attached: {step.attachments.map((name) => secretDisplayText(name, revealed)).join(", ")}
            </p>
          ) : null}
        </div>
      );
    case "assistant":
      return (
        <div className="space-y-1">
          <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">
            {secretDisplayText(step.text, revealed)}
          </p>
          {omittedNote(step.textOmittedChars) ? (
            <p className="text-ui-xs text-foreground-subtlest">{omittedNote(step.textOmittedChars)}</p>
          ) : null}
        </div>
      );
    case "tool":
      return (
        <div className="space-y-2">
          <div>
            <div className="text-ui-xs text-foreground-subtle">Input</div>
            <pre className="max-h-60 overflow-auto rounded-lg bg-surface px-2 py-1 font-mono text-ui-sm whitespace-pre-wrap break-all">
              {step.input ? secretDisplayText(step.input, revealed) : "(none)"}
            </pre>
            {omittedNote(step.inputOmittedChars) ? (
              <p className="text-ui-xs text-foreground-subtlest">{omittedNote(step.inputOmittedChars)}</p>
            ) : null}
          </div>
          <div>
            <div className="text-ui-xs text-foreground-subtle">{step.error ? "Error" : "Output"}</div>
            <pre className="max-h-80 overflow-auto rounded-lg bg-surface px-2 py-1 font-mono text-ui-sm whitespace-pre-wrap break-all">
              {step.error !== undefined
                ? secretDisplayText(step.error, revealed)
                : step.output
                  ? secretDisplayText(step.output, revealed)
                  : "(no output)"}
            </pre>
            {omittedNote(step.outputOmittedChars) ? (
              <p className="text-ui-xs text-foreground-subtlest">{omittedNote(step.outputOmittedChars)}</p>
            ) : null}
            {step.outputShortenedByHost ? (
              <p className="text-ui-xs text-foreground-subtlest">The recorded output was already shortened.</p>
            ) : null}
          </div>
        </div>
      );
    case "diff":
      return (
        <div className="space-y-2">
          {step.files.map((file) => (
            <DiffFile key={file.path} file={file} revealed={revealed} />
          ))}
          {step.omittedFiles ? (
            <p className="text-ui-xs text-foreground-subtlest">{step.omittedFiles} more files not shown.</p>
          ) : null}
        </div>
      );
    case "subagent-start":
      return null;
    case "subagent-end":
      return (
        <div className="space-y-1">
          {step.summary ? (
            <p className="whitespace-pre-wrap break-words text-ui-base text-foreground">
              {secretDisplayText(step.summary, revealed)}
            </p>
          ) : null}
          {step.unreadable ? <p className="text-ui-xs text-foreground-subtlest">Its steps could not be read.</p> : null}
        </div>
      );
  }
}

function statusText(step: SessionReplayStep): string | null {
  if (step.kind !== "tool") return null;
  switch (step.status) {
    case "completed":
      return null;
    case "running":
      return "did not finish";
    default:
      return step.status;
  }
}

export function SessionReplayView({ steps, position }: { steps: readonly SessionReplayStep[]; position: number }) {
  const currentRef = useRef<HTMLLIElement | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<number>>(new Set());
  // One confirmed reveal for this replay dialog; nothing is remembered.
  const reveal = useSecretReveal();
  const maskedCount = useMemo(
    () => steps.slice(0, position + 1).reduce((count, step) => count + maskedValueCount(step), 0),
    [steps, position],
  );
  useEffect(() => {
    currentRef.current?.scrollIntoView({ block: "nearest" });
  }, [position]);
  if (steps.length === 0) {
    return <p className="py-8 text-center text-ui-base text-foreground-subtle">Nothing recorded yet.</p>;
  }
  const shown = steps.slice(0, position + 1);
  return (
    <>
    <SecretMaskNotice masked={maskedCount} reveal={reveal} />
    <ol className="space-y-2" aria-label="Replay steps" data-testid="session-replay-steps">
      {shown.map((step) => {
        const current = step.index === position;
        const collapsible = step.kind === "tool" || step.kind === "diff";
        const open = !collapsible || current || expanded.has(step.index);
        const status = statusText(step);
        return (
          <li
            key={step.index}
            ref={current ? currentRef : undefined}
            data-testid="session-replay-step"
            data-step-kind={step.kind}
            aria-current={current ? "step" : undefined}
            className={cn(
              "rounded-lg border border-border px-3 py-2",
              step.depth === 1 && "ml-6",
              current ? "bg-selected" : "bg-card",
            )}
          >
            <button
              type="button"
              disabled={!collapsible || current}
              onClick={() =>
                setExpanded((previous) => {
                  const next = new Set(previous);
                  if (next.has(step.index)) next.delete(step.index);
                  else next.add(step.index);
                  return next;
                })
              }
              className="flex w-full items-center gap-2 text-left text-ui-sm text-foreground-subtle disabled:cursor-default"
            >
              <span className="tabular-nums text-foreground-subtlest">{step.index + 1}</span>
              <span className="truncate font-medium text-foreground">
                {secretDisplayText(describeReplayStep(step), reveal.revealed)}
              </span>
              {status ? <span className="shrink-0 text-warning">{status}</span> : null}
              {step.timestamp ? (
                <span className="ml-auto shrink-0 tabular-nums">{new Date(step.timestamp).toLocaleTimeString()}</span>
              ) : null}
            </button>
            {open ? (
              <div className="mt-2">
                <StepBody step={step} revealed={reveal.revealed} />
              </div>
            ) : null}
          </li>
        );
      })}
    </ol>
    </>
  );
}
