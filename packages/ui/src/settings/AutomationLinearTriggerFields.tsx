// Fields of the Linear label trigger (specs/linear-issue-tasks.md "Watching a label").
import { LINEAR_LABEL_DEFAULT_POLL_SECONDS, LINEAR_LABEL_POLL_LIMITS, type OrvletAutomationEventActivity } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { EventHistory } from "@/settings/AutomationMessageTriggerFields.js";
import type { AutomationTriggerDraft } from "@/settings/AutomationTriggerFields.js";

const LABEL_CLASSNAME = "text-ui-base font-normal leading-5 text-foreground-subtle";

export function LinearLabelFields({
  draft,
  activity,
  onChange,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-linear-label">
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-linear-label-name">Linear label</label>
        <Input
          id="automation-trigger-linear-label-name"
          data-testid="automation-trigger-linear-label-name"
          value={draft.linearLabel}
          placeholder="orvlet"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, linearLabel: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-linear-team">Team key (optional)</label>
        <Input
          id="automation-trigger-linear-team"
          data-testid="automation-trigger-linear-team"
          value={draft.linearTeamKey}
          placeholder="ENG"
          className="h-9 w-32 rounded-xl"
          onChange={(event) => onChange({ ...draft, linearTeamKey: event.target.value })}
        />
      </div>
      <div className="flex items-center gap-2">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-linear-poll">Check every</label>
        <Input
          id="automation-trigger-linear-poll"
          data-testid="automation-trigger-linear-poll"
          type="number"
          inputMode="numeric"
          min={LINEAR_LABEL_POLL_LIMITS.min}
          max={LINEAR_LABEL_POLL_LIMITS.max}
          value={draft.pollSeconds || String(LINEAR_LABEL_DEFAULT_POLL_SECONDS)}
          className="h-8 w-24"
          onChange={(event) => onChange({ ...draft, pollSeconds: event.target.value })}
        />
        <span className="text-ui-base text-foreground-subtle">seconds</span>
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Uses the Linear API key from Settings → Connectors → Linear, read on this Mac. The first check only notes the issues that already have the label; a new issue with the label starts one task, in Ask before changes. Nothing is posted to Linear.
      </p>
      <EventHistory
        title="Picked up"
        activity={activity}
        describe={(item) => item.instruction}
      />
    </div>
  );
}
