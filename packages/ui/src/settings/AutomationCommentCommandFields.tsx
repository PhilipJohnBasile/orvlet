// Fields of the comment-command trigger (specs/automation-triggers.md "Tasks from comments").
import { COMMENT_COMMAND_POLL_LIMITS, type OrvletAutomationEventActivity, type OrvletCommentCommandForge } from "@orvlet/shared";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { activityStatusLabel } from "@/settings/AutomationMessageTriggerFields.js";
import type { AutomationTriggerDraft } from "@/settings/AutomationTriggerFields.js";

const LABEL_CLASSNAME = "text-ui-base font-normal leading-5 text-foreground-subtle";

export function CommentCommandFields({
  draft,
  activity,
  onChange,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
}) {
  const cli = draft.forge === "gitlab" ? "GitLab CLI (glab)" : "GitHub CLI (gh)";
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-comment-command">
      <div className="flex items-center gap-2">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-forge">
          Forge
        </label>
        <Select value={draft.forge} onValueChange={(forge) => onChange({ ...draft, forge: forge as OrvletCommentCommandForge })}>
          <SelectTrigger id="automation-trigger-forge" className="h-8 w-32" aria-label="Forge" data-testid="automation-trigger-forge">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="github">GitHub</SelectItem>
            <SelectItem value="gitlab">GitLab</SelectItem>
          </SelectContent>
        </Select>
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-poll">
          Check every
        </label>
        <Input
          id="automation-trigger-poll"
          data-testid="automation-trigger-poll"
          type="number"
          inputMode="numeric"
          min={COMMENT_COMMAND_POLL_LIMITS.min}
          max={COMMENT_COMMAND_POLL_LIMITS.max}
          value={draft.pollSeconds}
          className="h-8 w-20"
          onChange={(event) => onChange({ ...draft, pollSeconds: event.target.value })}
        />
        <span className="text-ui-base text-foreground-subtle">seconds</span>
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-authors">
          Allowed authors
        </label>
        <Input
          id="automation-trigger-authors"
          data-testid="automation-trigger-authors"
          value={draft.allowedAuthors}
          spellCheck={false}
          placeholder="Only you"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, allowedAuthors: event.target.value })}
        />
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        Starts a task when a comment on an issue or pull request of this project&apos;s repository has a line
        like &quot;/orvlet add a test for the parser&quot; or &quot;@orvlet add a test for the parser&quot;. It uses {cli} on this Mac while Orvlet runs, reads
        only comments written after the trigger was turned on, and only from the authors listed (empty
        means only the account {cli} is signed in as). Tasks run in Ask before changes, and Orvlet never
        posts a reply or pushes without your approval.
      </p>
      {activity.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="automation-trigger-activity">
          <span className={LABEL_CLASSNAME}>Picked up</span>
          <ul className="flex flex-col gap-1">
            {activity.map((item) => (
              <li key={`${item.at}:${item.url ?? item.number}:${item.status}`} className="text-ui-sm text-foreground-subtle">
                <span className="text-foreground">{activityStatusLabel(item.status)}</span>
                {` · @${item.author} on #${item.number} · ${new Date(item.at).toLocaleString()} · "${item.instruction}"`}
                {item.reason && item.status !== "started" ? ` (${item.reason})` : ""}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
