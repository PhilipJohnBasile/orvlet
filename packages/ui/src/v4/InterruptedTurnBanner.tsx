// Interrupted turn (specs/interrupted-turns.md): the last turn ended without finishing (sleep, quit,
// crash, lost connection). Resume continues from the last completed step; Discard keeps the
// transcript and removes the state. Tool calls that were running have an unknown outcome and are
// listed; nothing is run again automatically.
import { memo, useState } from "react";
import { CircleAlertIcon } from "lucide-react";
import type { TurnInterruptionSnapshotState } from "@orvlet/shared/orvlet-protocol-v4";
import { Button } from "@/components/ui/button.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";

const MAX_LISTED_TOOL_CALLS = 5;

export const InterruptedTurnBanner = memo(function InterruptedTurnBanner({
  interruption,
  busy,
  onResume,
  onDiscard,
  onRestoreFiles,
}: {
  interruption: TurnInterruptionSnapshotState;
  busy: boolean;
  onResume: () => void;
  onDiscard: () => void;
  /** Restore files (specs/interrupted-turns.md): to the turn's start, or undo that restore. */
  onRestoreFiles?: (target: "turnStart" | "undo") => void;
}) {
  const { intl } = useOrvletIntl();
  const [confirming, setConfirming] = useState(false);
  const files = interruption.files;
  const restored = files?.restoredAt !== undefined;
  const listed = interruption.unknownToolCalls.slice(0, MAX_LISTED_TOOL_CALLS);
  const more = interruption.unknownToolCalls.length - listed.length;
  return (
    <div
      role="status"
      data-testid="interrupted-turn-banner"
      data-interruption-reason={interruption.reason}
      className="mb-3 flex w-full shrink-0 flex-col gap-2 rounded-xl border border-border bg-card px-3 py-2 text-ui-base text-foreground backdrop-blur-md"
    >
      <div className="flex flex-wrap items-center gap-2">
        <CircleAlertIcon className="size-4 shrink-0 text-foreground-subtle" aria-hidden="true" />
        <p className="min-w-0 flex-1">
          <span className="font-medium">{intl.formatMessage({ id: "interruptedTurn.title" })}</span>{" "}
          <span className="text-foreground-subtle">
            {intl.formatMessage({ id: `interruptedTurn.reason.${interruption.reason}` })}
          </span>
        </p>
        <Button
          type="button"
          size="sm"
          disabled={busy}
          onClick={onResume}
          data-testid="interrupted-turn-resume"
        >
          {intl.formatMessage({ id: "interruptedTurn.resume" })}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="ghost"
          disabled={busy}
          onClick={onDiscard}
          data-testid="interrupted-turn-discard"
        >
          {intl.formatMessage({ id: "interruptedTurn.discard" })}
        </Button>
      </div>
      {interruption.failureDetail ? (
        // Why the turn stopped, in the reporter's words (row 3107: an external agent's limit and
        // reset time). Display text only.
        <p className="text-ui-sm text-foreground" data-testid="interrupted-turn-failure-detail">
          {interruption.failureDetail}
        </p>
      ) : null}
      {listed.length > 0 ? (
        <div className="text-ui-sm text-foreground-subtle" data-testid="interrupted-turn-unknown-tools">
          <p>{intl.formatMessage({ id: "interruptedTurn.unknownOutcome" })}</p>
          <ul className="mt-1 list-disc pl-5">
            {listed.map((call) => (
              <li key={call.toolCallId} className="min-w-0">
                <span className="block truncate">
                  <span className="font-medium text-foreground">{call.toolName}</span>
                  {call.title ? ` — ${call.title}` : ""}
                </span>
                {call.outputTail ? (
                  <details data-testid="interrupted-turn-output">
                    <summary className="cursor-pointer">{intl.formatMessage({ id: "interruptedTurn.output.show" })}</summary>
                    <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-muted p-2 font-mono text-ui-sm text-foreground">
                      {call.outputTail}
                    </pre>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
          {more > 0 ? (
            <p className="mt-1">{intl.formatMessage({ id: "interruptedTurn.moreTools" }, { count: more })}</p>
          ) : null}
        </div>
      ) : null}
      {interruption.backgroundCommands?.length ? (
        <div className="text-ui-sm text-foreground-subtle" data-testid="interrupted-turn-background">
          <p>{intl.formatMessage({ id: "interruptedTurn.background.title" })}</p>
          <ul className="mt-1 list-disc pl-5">
            {interruption.backgroundCommands.slice(0, MAX_LISTED_TOOL_CALLS).map((call) => (
              <li key={call.toolCallId} className="min-w-0">
                <span className="block truncate">
                  <span className="font-medium text-foreground">Bash</span>
                  {call.title ? ` — ${call.title}` : ""}
                  {call.state ? (
                    <span data-background-state={call.state}>
                      {` (${intl.formatMessage({ id: `interruptedTurn.background.${call.state}` })})`}
                    </span>
                  ) : null}
                </span>
                {call.outputTail ? (
                  <details data-testid="interrupted-turn-background-output">
                    <summary className="cursor-pointer">{intl.formatMessage({ id: "interruptedTurn.output.show" })}</summary>
                    <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-muted p-2 font-mono text-ui-sm text-foreground">
                      {call.outputTail}
                    </pre>
                  </details>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {interruption.terminals?.tabs.length ? (
        // Readable text only (specs/interrupted-terminal-scrollback-v153-row-1230.md): nothing here
        // runs a command or restores a terminal.
        <div className="text-ui-sm text-foreground-subtle" data-testid="interrupted-turn-terminals">
          <p>{intl.formatMessage({ id: "interruptedTurn.terminals.title" })}</p>
          <ul className="mt-1 list-disc pl-5">
            {interruption.terminals.tabs.map((tab) => (
              <li key={tab.terminalId} className="min-w-0">
                <details data-testid="interrupted-turn-terminal-output">
                  <summary className="cursor-pointer truncate">
                    <span className="font-medium text-foreground">{tab.label}</span>
                    {tab.truncated ? ` ${intl.formatMessage({ id: "interruptedTurn.terminals.truncated" })}` : ""}
                  </summary>
                  <pre className="mt-1 max-h-40 overflow-auto rounded-lg bg-muted p-2 font-mono text-ui-sm text-foreground">
                    {tab.outputTail}
                  </pre>
                </details>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {files && onRestoreFiles ? (
        <div className="text-ui-sm text-foreground-subtle" data-testid="interrupted-turn-files">
          <div className="flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1">
              {restored
                ? intl.formatMessage({ id: "interruptedTurn.files.restored" })
                : intl.formatMessage({ id: "interruptedTurn.files.changed" }, { count: files.changedCount })}
              {files.late ? ` ${intl.formatMessage({ id: "interruptedTurn.files.late" })}` : ""}
            </p>
            {restored ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => onRestoreFiles("undo")}
                data-testid="interrupted-turn-undo-restore"
              >
                {intl.formatMessage({ id: "interruptedTurn.files.undo" })}
              </Button>
            ) : files.changedCount > 0 && !confirming ? (
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={busy}
                onClick={() => setConfirming(true)}
                data-testid="interrupted-turn-restore-files"
              >
                {intl.formatMessage({ id: "interruptedTurn.files.restore" })}
              </Button>
            ) : null}
          </div>
          {confirming && !restored ? (
            <div className="mt-1 flex flex-wrap items-center gap-2" data-testid="interrupted-turn-restore-confirm">
              <p className="min-w-0 flex-1 text-foreground">
                {intl.formatMessage({ id: "interruptedTurn.files.confirm" }, { count: files.changedCount })}
              </p>
              <Button
                type="button"
                size="sm"
                disabled={busy}
                onClick={() => {
                  setConfirming(false);
                  onRestoreFiles("turnStart");
                }}
                data-testid="interrupted-turn-restore-confirm-button"
              >
                {intl.formatMessage({ id: "interruptedTurn.files.confirmRestore" })}
              </Button>
              <Button type="button" size="sm" variant="ghost" onClick={() => setConfirming(false)}>
                {intl.formatMessage({ id: "interruptedTurn.files.cancel" })}
              </Button>
            </div>
          ) : null}
          {!restored && files.changedPaths.length > 0 ? (
            <details className="mt-1">
              <summary className="cursor-pointer">{intl.formatMessage({ id: "interruptedTurn.files.show" })}</summary>
              <ul className="mt-1 list-disc pl-5">
                {files.changedPaths.map((path) => (
                  <li key={path} className="truncate font-mono">
                    {path}
                  </li>
                ))}
              </ul>
              {files.changedCount > files.changedPaths.length ? (
                <p className="mt-1">
                  {intl.formatMessage(
                    { id: "interruptedTurn.files.more" },
                    { count: files.changedCount - files.changedPaths.length },
                  )}
                </p>
              ) : null}
            </details>
          ) : null}
        </div>
      ) : null}
    </div>
  );
});
