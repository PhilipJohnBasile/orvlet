// Learned shortcut replay (specs/learned-shortcut-replay.md): the panel shown when an exact
// re-trigger matches a saved shortcut. It lists every step that will run — the same list the
// service replays — and asks for each step in turn. It is presentational: the page wires the
// approve/deny callbacks to the LearnedShortcutReplayPort of the Host that owns the workspace.
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";

export interface ShortcutReplayStepView {
  number: number;
  tool: string;
  /** One line describing the step's subject (app, URL, text); full input stays in the service. */
  detail: string;
  approvalScope: "once" | "project";
  status: "pending" | "approved" | "done" | "denied" | "failed" | "skipped" | "recorded";
}

export interface ShortcutReplayPanelProps {
  /** The exact request text that matched. */
  trigger: string;
  steps: ShortcutReplayStepView[];
  /** True while the approved step is running (no further step can be approved yet). */
  busy?: boolean;
  onApprove: (number: number) => void;
  onDeny: (number: number) => void;
  /** The last step that ran, for the headline's completed/stopped sentence. */
  stoppedAt?: number;
  /** "review" lists saved shortcuts; the default is the replay surface at a matched request. */
  mode?: "replay" | "review";
}

function statusId(status: ShortcutReplayStepView["status"]): string {
  switch (status) {
    case "pending":
      return "";
    case "approved":
      return "shortcutReplay.status.approved";
    case "done":
      return "shortcutReplay.status.done";
    case "denied":
      return "shortcutReplay.status.denied";
    case "failed":
      return "shortcutReplay.status.failed";
    case "skipped":
      return "shortcutReplay.status.skipped";
    case "recorded":
      return "shortcutReplay.status.recorded";
  }
}

export function ShortcutReplayPanel({ trigger, steps, busy, onApprove, onDeny, stoppedAt, mode = "replay" }: ShortcutReplayPanelProps) {
  const { intl } = useOrvletIntl();
  const total = steps.length;
  const stopped = stoppedAt !== undefined;
  const completed = stopped ? false : steps.every((step) => step.status === "done");
  const pending = steps.find((step) => step.status === "pending");
  return (
    <section className="flex w-full flex-col gap-3" data-testid="shortcut-replay" aria-label={intl.formatMessage({ id: "shortcutReplay.title" })}>
      <h2 className="text-ui-lg font-semibold text-foreground" data-testid="shortcut-replay-title">
        {intl.formatMessage({ id: mode === "review" ? "shortcutReplay.reviewTitle" : "shortcutReplay.title" })}
      </h2>
      <p className="text-ui-base leading-5 text-foreground" data-testid="shortcut-replay-intro">
        {intl.formatMessage({ id: mode === "review" ? "shortcutReplay.reviewIntro" : "shortcutReplay.intro" })}
      </p>
      <p className="text-ui-sm leading-5 text-foreground-subtle" data-testid="shortcut-replay-nomodel">
        {intl.formatMessage({ id: "shortcutReplay.noModel" })}
      </p>
      <p className="break-all font-mono text-ui-sm text-foreground-subtle" data-testid="shortcut-replay-trigger">
        {trigger}
      </p>
      <ol className="flex flex-col gap-2">
        {steps.map((step) => (
          <li
            key={step.number}
            className="rounded-lg bg-muted p-2"
            data-testid="shortcut-replay-step"
            data-shortcut-step={step.number}
            data-shortcut-status={step.status}
          >
            <p className="text-ui-base leading-5 text-foreground">
              <span className="font-medium">{intl.formatMessage({ id: "shortcutReplay.step" }, { number: step.number, total })}</span>{" "}
              <code className="font-mono">{step.tool}</code>
            </p>
            <p className="break-all font-mono text-ui-sm text-foreground-subtle">{step.detail}</p>
            <p className="text-ui-sm leading-5 text-foreground-subtle">
              {intl.formatMessage({ id: `shortcutReplay.scope.${step.approvalScope}` })}
            </p>
            {statusId(step.status) ? (
              <p className="text-ui-sm leading-5 text-foreground" data-testid={`shortcut-replay-status-${step.number}`}>
                {intl.formatMessage({ id: statusId(step.status) })}
              </p>
            ) : null}
            {step.status === "pending" && pending?.number === step.number ? (
              <div className="mt-2 flex gap-2">
                <Button
                  data-testid="shortcut-replay-approve"
                  disabled={busy}
                  onClick={() => onApprove(step.number)}
                >
                  {intl.formatMessage({ id: "shortcutReplay.approveStep" }, { number: step.number })}
                </Button>
                <Button data-testid="shortcut-replay-deny" disabled={busy} variant="outline" onClick={() => onDeny(step.number)}>
                  {intl.formatMessage({ id: "shortcutReplay.denyStep" })}
                </Button>
              </div>
            ) : null}
          </li>
        ))}
      </ol>
      {mode === "replay" ? (
        <p className="text-ui-base leading-5 text-foreground" data-testid="shortcut-replay-outcome">
          {stopped
            ? intl.formatMessage({ id: "shortcutReplay.stopped" }, { number: stoppedAt })
            : completed
              ? intl.formatMessage({ id: "shortcutReplay.completed" }, { total })
              : ""}
        </p>
      ) : null}
    </section>
  );
}
