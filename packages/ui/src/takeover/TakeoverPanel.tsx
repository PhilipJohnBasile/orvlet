// Per-action takeover (specs/takeover-audit.md): the panel at an approval point where the user
// takes control of the agent's browser or computer-use step and hands it back, with the recorded
// audit underneath. Presentational: the page wires takeControl/handBack/decide to the Host's
// takeover session and feeds the audit lines back in.
import { useState } from "react";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { Button } from "@/components/ui/button.js";

export interface TakeoverPanelProps {
  /** Who holds control right now. */
  owner: "agent" | "user";
  /** The approval that is open while the user has control, when one was pending at takeover. */
  pendingStep?: { tool: string; step: number; total?: number };
  /** Recorded audit lines, oldest first. */
  audit: string[];
  onTakeControl: () => void;
  onHandBack: () => void;
  /** The user's own decision at the open approval point (they hold control). */
  onDecide?: (decision: { kind: "approve" | "deny"; tool: string; step?: number }) => void;
  /** Save the ordered audit under the project's .orvlet folder. */
  onSaveAudit?: () => void;
  /** Open the saved audit for replay and show what it holds. */
  onReplayAudit?: () => void;
  savedPath?: string | null;
  replay?: { ok: true; entries: string[] } | { ok: false; reason: string } | null;
}

export function TakeoverPanel({
  owner,
  pendingStep,
  audit,
  onTakeControl,
  onHandBack,
  onDecide,
  onSaveAudit,
  onReplayAudit,
  savedPath,
  replay,
}: TakeoverPanelProps) {
  const { intl } = useOrvletIntl();
  const [auditOpen, setAuditOpen] = useState(false);
  const user = owner === "user";
  const compactIdle = !user && !pendingStep && audit.length === 0 && !savedPath && !replay;
  const showAuditDetails = !compactIdle || auditOpen;
  return (
    <section className="flex w-full flex-col gap-2" data-testid="takeover-panel" data-takeover-owner={owner}>
      {compactIdle ? (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="size-1.5 shrink-0 rounded-full bg-foreground-subtle" aria-hidden="true" />
            <h2 className="truncate text-ui-xs font-medium text-foreground-subtle" data-testid="takeover-title">
              {intl.formatMessage({ id: "takeover.agentHolds" })}
            </h2>
          </div>
          <div className="flex shrink-0 items-center gap-2">
            <Button
              type="button"
              variant="ghost"
              size="xs"
              className="text-foreground-subtle hover:text-foreground"
              aria-expanded={auditOpen}
              onClick={() => setAuditOpen((open) => !open)}
            >
              {intl.formatMessage({ id: "audit.title" })}
            </Button>
            <Button type="button" variant="outline" size="xs" data-testid="takeover-take-control" onClick={onTakeControl}>
              {intl.formatMessage({ id: "takeover.takeControl" })}
            </Button>
          </div>
        </div>
      ) : (
        <h2 className="text-ui-base font-semibold text-foreground" data-testid="takeover-title">
          {user ? intl.formatMessage({ id: "takeover.title" }) : intl.formatMessage({ id: "takeover.agentHolds" })}
        </h2>
      )}
      {user ? (
        <>
          <p className="text-ui-sm leading-5 text-foreground" data-testid="takeover-subtitle">
            {intl.formatMessage({ id: "takeover.subtitle" })}
          </p>
          <p className="text-ui-xs leading-5 text-foreground-subtle" data-testid="takeover-agent-paused">
            {intl.formatMessage({ id: "takeover.agentPaused" })}
          </p>
          {pendingStep ? (
            <p className="text-ui-sm leading-5 text-foreground" data-testid="takeover-pending-step">
              {intl.formatMessage(
                { id: pendingStep.total === undefined ? "takeover.stepTakenOverNoTotal" : "takeover.stepTakenOver" },
                {
                  number: pendingStep.step,
                  ...(pendingStep.total !== undefined ? { total: pendingStep.total } : {}),
                },
              )}{" "}
              <code className="font-mono">{pendingStep.tool}</code>
              {onDecide ? (
                <span className="mt-2 flex gap-2">
                  <Button size="xs" data-testid="takeover-approve" onClick={() => onDecide({ kind: "approve", tool: pendingStep.tool, step: pendingStep.step })}>
                    {intl.formatMessage({ id: "shortcutReplay.approveStep" }, { number: pendingStep.step })}
                  </Button>
                  <Button
                    size="xs"
                    data-testid="takeover-deny"
                    variant="outline"
                    onClick={() => onDecide({ kind: "deny", tool: pendingStep.tool, step: pendingStep.step })}
                  >
                    {intl.formatMessage({ id: "shortcutReplay.denyStep" })}
                  </Button>
                </span>
              ) : null}
            </p>
          ) : null}
          <Button size="sm" data-testid="takeover-handback" onClick={onHandBack}>
            {intl.formatMessage({ id: "takeover.handBack" })}
          </Button>
        </>
      ) : !compactIdle ? (
        <Button variant="outline" size="sm" className="w-fit" data-testid="takeover-take-control" onClick={onTakeControl}>
          {intl.formatMessage({ id: "takeover.takeControl" })}
        </Button>
      ) : null}
      {showAuditDetails ? (
        <>
          <p className="text-ui-xs leading-4 text-foreground-subtle" data-testid="takeover-recorded">
            {intl.formatMessage({ id: "takeover.recorded" })}
          </p>
          {onSaveAudit || onReplayAudit ? (
            <div className="flex flex-wrap items-center gap-1.5">
              {onSaveAudit ? (
                <Button size="xs" data-testid="takeover-save-audit" variant="outline" disabled={audit.length === 0} onClick={onSaveAudit}>
                  {intl.formatMessage({ id: "audit.export" })}
                </Button>
              ) : null}
              {onReplayAudit ? (
                <Button size="xs" data-testid="takeover-replay-audit" variant="outline" disabled={audit.length === 0 && !savedPath} onClick={onReplayAudit}>
                  {intl.formatMessage({ id: "audit.replay" })}
                </Button>
              ) : null}
              {savedPath ? (
                <span className="text-ui-sm text-foreground-subtle" data-testid="takeover-saved-path">
                  {intl.formatMessage({ id: "audit.saved" }, { path: savedPath })}
                </span>
              ) : null}
            </div>
          ) : null}
          {replay ? (
            <div className="flex flex-col gap-1" data-testid="takeover-replay-result" data-replay-ok={replay.ok ? "yes" : "no"}>
              {replay.ok ? (
                <>
                  <p className="text-ui-sm leading-5 text-foreground-subtle">
                    {intl.formatMessage({ id: "audit.replayed" }, { count: replay.entries.length })}
                  </p>
                  {replay.entries.map((entry, index) => (
                    <p key={index} className="font-mono text-ui-sm leading-5 text-foreground" data-testid="takeover-replay-entry">
                      {entry}
                    </p>
                  ))}
                </>
              ) : (
                <p className="text-ui-sm leading-5 text-destructive">
                  {intl.formatMessage({ id: "audit.refused" }, { reason: replay.reason })}
                </p>
              )}
            </div>
          ) : null}
          <div className="flex flex-col gap-1" data-testid="takeover-audit" aria-label={intl.formatMessage({ id: "audit.title" })}>
            {audit.length === 0 ? (
              <p className="text-ui-sm leading-5 text-foreground-subtle" data-testid="takeover-audit-empty">
                {intl.formatMessage({ id: "audit.empty" })}
              </p>
            ) : (
              <ol className="flex flex-col gap-1">
                {audit.map((line, index) => (
                  <li key={index} className="text-ui-sm leading-5 text-foreground" data-testid="takeover-audit-entry">
                    {line}
                  </li>
                ))}
              </ol>
            )}
          </div>
        </>
      ) : null}
    </section>
  );
}
