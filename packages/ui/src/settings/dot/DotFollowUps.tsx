import { useState } from "react";
import { DOT_ITEM_MAX_LENGTH, type DotFollowUp } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import type { DotState } from "@/hooks/useDot.js";
import { requestOpenTaskForApproval } from "@/lib/waitingApprovals.js";
import { formatDateTime } from "@/settings/automationFormat.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

type Act = (action: () => Promise<unknown>, success?: string) => Promise<boolean>;

const DELAYS = [
  { minutes: 10, label: "In 10 minutes" },
  { minutes: 60, label: "In 1 hour" },
  { minutes: 24 * 60, label: "Tomorrow, at this time" },
];

const STATUS: Record<DotFollowUp["status"], string> = {
  scheduled: "Scheduled",
  running: "Running",
  done: "Done",
  failed: "Failed",
  cancelled: "Cancelled",
};

/**
 * The confirmation that schedules one follow-up in a research run's own chat (specs/dots.md,
 * "Follow-ups in a research chat"). Nothing is scheduled until the user presses Schedule.
 */
export function DotFollowUpForm({ dot, act, taskId, onDone }: { dot: DotState; act: Act; taskId: string; onDone: () => void }) {
  const [delayMinutes, setDelayMinutes] = useState(DELAYS[1]!.minutes);
  const [note, setNote] = useState("");
  const name = dot.view!.settings!.name;
  const runAt = formatDateTime(Date.now() + delayMinutes * 60_000);
  return (
    <div className="space-y-2 px-3 pb-3" data-testid="settings-dot-follow-up-form">
      <p className="text-ui-sm text-foreground">
        {`${name} will continue this research chat once, about ${runAt}, with read-only tools only. Its update appears in this chat and under Follow-ups. You can cancel it before it runs.`}
      </p>
      <div className="flex flex-wrap gap-2">
        <Select value={String(delayMinutes)} onValueChange={(value) => setDelayMinutes(Number(value))}>
          <SelectTrigger size="sm" aria-label="When to follow up" data-testid="settings-dot-follow-up-delay">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {DELAYS.map((choice) => (
              <SelectItem key={choice.minutes} value={String(choice.minutes)}>
                {choice.label}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          className="min-w-0 flex-1"
          value={note}
          maxLength={DOT_ITEM_MAX_LENGTH}
          aria-label="What to look at again (optional)"
          data-testid="settings-dot-follow-up-note"
          placeholder="What to look at again (optional)"
          onChange={(event) => setNote(event.target.value)}
        />
      </div>
      <div className="flex gap-2">
        <Button
          size="sm"
          data-testid="settings-dot-follow-up-schedule"
          onClick={() =>
            void act(
              () => dot.run((service) => service.scheduleFollowUp({ taskId, delayMinutes, ...(note.trim() ? { note: note.trim() } : {}) })),
              "Follow-up scheduled.",
            ).then((ok) => {
              if (ok) onDone();
            })
          }
        >
          Schedule follow-up
        </Button>
        <Button size="sm" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Follow-ups in research chats, with Open, Cancel (before it runs) and the follow-up's own answer. */
export function DotFollowUpList({ dot, act, blocked }: { dot: DotState; act: Act; blocked: boolean }) {
  if (dot.followUps.length === 0) return null;
  const workspacePath = dot.view!.researchWorkspacePath;
  return (
    <div className="space-y-2">
      <h4 className="text-ui-base font-medium text-foreground">Follow-ups</h4>
      <SettingsGroupCard>
        <ul aria-label="Follow-ups" data-testid="settings-dot-follow-ups">
          {dot.followUps.map((followUp) => (
            <li key={followUp.automationId} className="border-b border-border last:border-b-0" data-testid="settings-dot-follow-up-row" data-status={followUp.status}>
              <SettingsRow
                label={`${STATUS[followUp.status]}${followUp.runAt ? ` · ${formatDateTime(followUp.runAt)}` : ""}`}
                description={followUp.error ?? "Continues a research chat once, read-only."}
                control={
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => requestOpenTaskForApproval({ taskId: followUp.taskId, workspacePath, openWorkspaceIfMissing: true })}>
                      Open
                    </Button>
                    {followUp.status === "scheduled" ? (
                      <Button
                        size="sm"
                        variant="outline"
                        disabled={blocked}
                        data-testid="settings-dot-follow-up-cancel"
                        onClick={() => void act(() => dot.run((service) => service.cancelFollowUp({ automationId: followUp.automationId })), "Follow-up cancelled.")}
                      >
                        Cancel
                      </Button>
                    ) : null}
                  </div>
                }
              />
              {followUp.result ? (
                <p className="whitespace-pre-wrap break-words px-3 pb-2 text-ui-sm text-foreground-subtle" data-testid="settings-dot-follow-up-result">
                  {followUp.result}
                </p>
              ) : null}
            </li>
          ))}
        </ul>
      </SettingsGroupCard>
    </div>
  );
}
