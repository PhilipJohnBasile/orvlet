// Shared history and source-specific fields for Mail and Slack automation triggers.
import type { OrvletAutomationEventActivity } from "@orvlet/shared";
import { MAIL_MESSAGE_DEFAULT_POLL_SECONDS, MAIL_MESSAGE_POLL_LIMITS } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import type { AutomationTriggerDraft } from "@/settings/AutomationTriggerFields.js";

const LABEL_CLASSNAME = "text-ui-base font-normal leading-5 text-foreground-subtle";

export function activityStatusLabel(status: OrvletAutomationEventActivity["status"]): string {
  return status === "started" ? "Started" : status === "waiting" ? "Waiting" : status === "failed" ? "Failed" : "Ignored";
}

export function EventHistory({
  title,
  activity,
  describe,
}: {
  title: string;
  activity: readonly OrvletAutomationEventActivity[];
  describe: (item: OrvletAutomationEventActivity) => string;
}) {
  if (activity.length === 0) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="automation-trigger-activity">
      <span className={LABEL_CLASSNAME}>{title}</span>
      <ul className="flex flex-col gap-1">
        {activity.map((item) => (
          <li key={`${item.at}:${item.url ?? item.number}:${item.status}`} className="text-ui-sm text-foreground-subtle">
            <span className="text-foreground">{activityStatusLabel(item.status)}</span>
            {` · ${new Date(item.at).toLocaleString()} · ${describe(item)}`}
            {item.reason && item.status !== "started" ? ` (${item.reason})` : ""}
          </li>
        ))}
      </ul>
    </div>
  );
}

function SecondsField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  return (
    <div className="flex items-center gap-2">
      <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-mail-poll">Check every</label>
      <Input
        id="automation-trigger-mail-poll"
        data-testid="automation-trigger-mail-poll"
        type="number"
        inputMode="numeric"
        min={MAIL_MESSAGE_POLL_LIMITS.min}
        max={MAIL_MESSAGE_POLL_LIMITS.max}
        value={value || String(MAIL_MESSAGE_DEFAULT_POLL_SECONDS)}
        className="h-8 w-24"
        onChange={(event) => onChange(event.target.value)}
      />
      <span className="text-ui-base text-foreground-subtle">seconds</span>
    </div>
  );
}

export function MailMessageFields({
  draft,
  activity,
  onChange,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-mail-message">
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-mail-sender">Sender contains</label>
        <Input
          id="automation-trigger-mail-sender"
          data-testid="automation-trigger-mail-sender"
          value={draft.mailSenderContains}
          placeholder="person@example.com"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, mailSenderContains: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-mail-subject">Subject contains</label>
        <Input
          id="automation-trigger-mail-subject"
          data-testid="automation-trigger-mail-subject"
          value={draft.mailSubjectContains}
          placeholder="Build finished"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, mailSubjectContains: event.target.value })}
        />
      </div>
      <SecondsField value={draft.pollSeconds} onChange={(pollSeconds) => onChange({ ...draft, pollSeconds })} />
      <p className="text-ui-sm text-foreground-subtle">
        Checks the Inbox using the read-only Apple Data Mail connector while Orvlet runs. macOS Mail Automation access is required. Matching message text is passed as outside input; tasks run in Ask before changes.
      </p>
      <EventHistory title="History" activity={activity} describe={(item) => item.instruction} />
    </div>
  );
}

export function SlackChannelMessageFields({
  draft,
  activity,
  onChange,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-slack-channel-message">
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-slack-channel">Slack channel ID</label>
        <Input
          id="automation-trigger-slack-channel"
          data-testid="automation-trigger-slack-channel"
          value={draft.slackChannelId}
          spellCheck={false}
          placeholder="C0123456789"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, slackChannelId: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-slack-author">Author ID (optional)</label>
        <Input
          id="automation-trigger-slack-author"
          data-testid="automation-trigger-slack-author"
          value={draft.slackAuthorId}
          spellCheck={false}
          placeholder="U0123456789"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, slackAuthorId: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-slack-text">Message contains (optional)</label>
        <Input
          id="automation-trigger-slack-text"
          data-testid="automation-trigger-slack-text"
          value={draft.slackTextContains}
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, slackTextContains: event.target.value })}
        />
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Uses channel messages received by an enabled Slack Socket Mode connection. The Slack app must subscribe to channel message events and have the required read scopes. Without an author ID, only senders on that Slack channel&apos;s Allowed senders list (Settings → Messaging channels) start this automation. Direct messages do not trigger it. Matching post text is passed as outside input; tasks run in Ask before changes.
      </p>
      <EventHistory title="History" activity={activity} describe={(item) => item.instruction} />
    </div>
  );
}
