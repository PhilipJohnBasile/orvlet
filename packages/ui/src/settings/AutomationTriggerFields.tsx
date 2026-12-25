// Trigger choice in the automation editor (specs/automation-triggers.md "Interface").
import {
  AUTOMATION_EVENT_TRIGGER_KINDS,
  AUTOMATION_EVENT_TRIGGER_LABEL,
  COMMENT_COMMAND_DEFAULT_POLL_SECONDS,
  FILE_CHANGED_DEBOUNCE_LIMITS,
  FILE_CHANGED_DEFAULT_DEBOUNCE_SECONDS,
  FILE_CHANGED_DEFAULT_GLOB,
  normalizeAutomationEventTrigger,
  SCRIPT_WATCHER_DEFAULT_INTERVAL_SECONDS,
  type OrvletAutomationEventActivity,
  type OrvletAutomationEventTrigger,
  type OrvletAutomationEventTriggerKind,
  type OrvletCommentCommandForge,
} from "@orvlet/shared";
import { GitHubWebhookFields } from "@/settings/GitHubWebhookFields.js";
import { LinearLabelFields } from "@/settings/AutomationLinearTriggerFields.js";
import { CommentCommandFields } from "@/settings/AutomationCommentCommandFields.js";
import { Input } from "@/components/ui/input.js";
import {
  McpEventFields,
  PullRequestFields,
  ScriptWatcherFields,
  WebhookFields,
} from "@/settings/AutomationTriggerExtraFields.js";
import {
  MailMessageFields,
  SlackChannelMessageFields,
} from "@/settings/AutomationMessageTriggerFields.js";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";

/**
 * What starts the task: a repeat schedule, an RFC 5545 recurrence rule (ledger row 1905), Run now only
 * (ledger row 1781, "Manual trigger"), or an event. Only the event kinds are stored as an event trigger.
 */
export type AutomationTriggerChoice = "schedule" | "rrule" | "manual" | OrvletAutomationEventTriggerKind;

/** True for the choices that are an event trigger, not a schedule, a rule or Run now only. */
export function isEventTriggerChoice(kind: AutomationTriggerChoice): kind is OrvletAutomationEventTriggerKind {
  return kind !== "schedule" && kind !== "rrule" && kind !== "manual";
}

export interface AutomationTriggerDraft {
  kind: AutomationTriggerChoice;
  /** The RFC 5545 rule text of the "rrule" choice. */
  rrule: string;
  glob: string;
  debounceSeconds: string;
  forge: OrvletCommentCommandForge;
  pollSeconds: string;
  /** Comma-separated logins; empty means only the signed-in account. */
  allowedAuthors: string;
  includeUpdates: boolean;
  includeDrafts: boolean;
  script: string;
  intervalSeconds: string;
  /** SHA-256 of the webhook token; the token itself is only shown right after it is created. */
  tokenHash: string;
  githubRepository: string;
  githubSecretId: string;
  mailSenderContains: string;
  mailSubjectContains: string;
  slackChannelId: string;
  slackAuthorId: string;
  slackTextContains: string;
  /** Linear label trigger (specs/linear-issue-tasks.md). */
  linearLabel: string;
  linearTeamKey: string;
  /** MCP event trigger: the server's address on this computer, the event name and JSON arguments. */
  serverUrl: string;
  event: string;
  argumentsJson: string;
  webhookPromptTemplate: string;
  webhookFiltersJson: string;
  webhookReplayKey: string;
  webhookCoalesceKey: string;
  webhookCoalesceWindowSeconds: string;
}

const DRAFT_DEFAULTS = {
  rrule: "",
  glob: FILE_CHANGED_DEFAULT_GLOB,
  debounceSeconds: String(FILE_CHANGED_DEFAULT_DEBOUNCE_SECONDS),
  forge: "github" as OrvletCommentCommandForge,
  pollSeconds: String(COMMENT_COMMAND_DEFAULT_POLL_SECONDS),
  allowedAuthors: "",
  includeUpdates: false,
  includeDrafts: false,
  script: "",
  intervalSeconds: String(SCRIPT_WATCHER_DEFAULT_INTERVAL_SECONDS),
  tokenHash: "",
  githubRepository: "", githubSecretId: "",
  mailSenderContains: "",
  mailSubjectContains: "",
  slackChannelId: "",
  slackAuthorId: "",
  slackTextContains: "",
  linearLabel: "",
  linearTeamKey: "",
  serverUrl: "",
  event: "",
  argumentsJson: "{}",
  webhookPromptTemplate: "",
  webhookFiltersJson: "",
  webhookReplayKey: "",
  webhookCoalesceKey: "",
  webhookCoalesceWindowSeconds: "120",
};

export function automationTriggerDraftOf(
  trigger: OrvletAutomationEventTrigger | undefined,
  schedule?: { rrule?: string; manualOnly?: boolean },
): AutomationTriggerDraft {
  if (!trigger && schedule?.manualOnly) return { ...DRAFT_DEFAULTS, kind: "manual" };
  if (!trigger && schedule?.rrule) return { ...DRAFT_DEFAULTS, kind: "rrule", rrule: schedule.rrule };
  if (!trigger) return { kind: "schedule", ...DRAFT_DEFAULTS };
  if (trigger.kind === "file-changed") {
    return { ...DRAFT_DEFAULTS, kind: trigger.kind, glob: trigger.glob, debounceSeconds: String(trigger.debounceSeconds) };
  }
  if (trigger.kind === "comment-command") {
    return {
      ...DRAFT_DEFAULTS,
      kind: trigger.kind,
      forge: trigger.forge,
      pollSeconds: String(trigger.pollSeconds),
      allowedAuthors: trigger.allowedAuthors.join(", "),
    };
  }
  if (trigger.kind === "pull-request-opened") {
    return {
      ...DRAFT_DEFAULTS,
      kind: trigger.kind,
      pollSeconds: String(trigger.pollSeconds),
      includeUpdates: trigger.includeUpdates,
      includeDrafts: trigger.includeDrafts,
    };
  }
  if (trigger.kind === "script-watcher") {
    return { ...DRAFT_DEFAULTS, kind: trigger.kind, script: trigger.script, intervalSeconds: String(trigger.intervalSeconds) };
  }
  if (trigger.kind === "github-pull-request-webhook") return { ...DRAFT_DEFAULTS, kind: trigger.kind,
    githubRepository: trigger.repository, githubSecretId: trigger.secretId,
    includeUpdates: trigger.includeUpdates, includeDrafts: trigger.includeDrafts,
  };
  if (trigger.kind === "webhook") return { ...DRAFT_DEFAULTS, kind: trigger.kind, tokenHash: trigger.tokenHash,
    webhookPromptTemplate: trigger.promptTemplate ?? "",
    webhookFiltersJson: trigger.filters ? JSON.stringify(trigger.filters, null, 2) : "",
    webhookReplayKey: trigger.dedupe?.replayKey ?? "",
    webhookCoalesceKey: trigger.dedupe?.coalesceKey ?? "",
    webhookCoalesceWindowSeconds: String(trigger.dedupe?.coalesceWindowSeconds ?? 120) };
  if (trigger.kind === "mcp-event") {
    return {
      ...DRAFT_DEFAULTS,
      kind: trigger.kind,
      serverUrl: trigger.serverUrl,
      event: trigger.event,
      argumentsJson: JSON.stringify(trigger.arguments),
    };
  }
  if (trigger.kind === "mail-message") {
    return {
      ...DRAFT_DEFAULTS,
      kind: trigger.kind,
      pollSeconds: String(trigger.pollSeconds),
      mailSenderContains: trigger.senderContains,
      mailSubjectContains: trigger.subjectContains,
    };
  }
  if (trigger.kind === "slack-channel-message") {
    return {
      ...DRAFT_DEFAULTS,
      kind: trigger.kind,
      slackChannelId: trigger.channelId,
      slackAuthorId: trigger.authorId,
      slackTextContains: trigger.textContains,
    };
  }
  if (trigger.kind === "linear-label") {
    return { ...DRAFT_DEFAULTS, kind: trigger.kind, linearLabel: trigger.label, linearTeamKey: trigger.teamKey, pollSeconds: String(trigger.pollSeconds) };
  }
  return { ...DRAFT_DEFAULTS, kind: trigger.kind };
}

/** The trigger to submit, or an English problem; `null` trigger means "on a schedule". */
export function parseAutomationTriggerDraft(
  draft: AutomationTriggerDraft,
): { trigger: OrvletAutomationEventTrigger | null; problem: string | null } {
  if (!isEventTriggerChoice(draft.kind)) return { trigger: null, problem: null };
  try {
    return {
      trigger: normalizeAutomationEventTrigger({
        kind: draft.kind,
        glob: draft.glob,
        debounceSeconds: Number(draft.debounceSeconds),
        forge: draft.forge,
        pollSeconds: Number(draft.pollSeconds),
        allowedAuthors: draft.allowedAuthors,
        includeUpdates: draft.includeUpdates,
        includeDrafts: draft.includeDrafts,
        script: draft.script,
        intervalSeconds: Number(draft.intervalSeconds),
        tokenHash: draft.tokenHash,
        promptTemplate: draft.webhookPromptTemplate || undefined,
        filters: draft.webhookFiltersJson.trim() ? (JSON.parse(draft.webhookFiltersJson) as unknown) : undefined,
        dedupe: draft.webhookReplayKey || draft.webhookCoalesceKey ? {
          ...(draft.webhookReplayKey ? { replayKey: draft.webhookReplayKey } : {}),
          ...(draft.webhookCoalesceKey ? { coalesceKey: draft.webhookCoalesceKey, coalesceWindowSeconds: Number(draft.webhookCoalesceWindowSeconds) } : {}),
        } : undefined,
        repository: draft.githubRepository, secretId: draft.githubSecretId,
        serverUrl: draft.serverUrl,
        event: draft.event,
        arguments: draft.argumentsJson,
        senderContains: draft.mailSenderContains,
        subjectContains: draft.mailSubjectContains,
        channelId: draft.slackChannelId,
        authorId: draft.slackAuthorId,
        textContains: draft.slackTextContains,
        label: draft.linearLabel,
        teamKey: draft.linearTeamKey,
      }),
      problem: null,
    };
  } catch (error) {
    return { trigger: null, problem: error instanceof Error ? error.message : String(error) };
  }
}

const CHOICE_LABEL: Record<AutomationTriggerChoice, string> = {
  schedule: "On a schedule",
  rrule: "On a recurrence rule (RRULE)",
  manual: "Manual (Run now only)",
  ...AUTOMATION_EVENT_TRIGGER_LABEL,
};

export function AutomationTriggerSelect({
  value,
  eventsAllowed,
  fieldClassName,
  onChange,
}: {
  value: AutomationTriggerChoice;
  /** Event triggers are available for local projects only. */
  eventsAllowed: boolean;
  fieldClassName: string;
  onChange: (value: AutomationTriggerChoice) => void;
}) {
  return (
    <div className={fieldClassName}>
      <label className="text-ui-base font-normal leading-5 text-foreground-subtle" htmlFor="automation-trigger">
        Trigger
      </label>
      <Select value={value} onValueChange={(next) => onChange(next as AutomationTriggerChoice)}>
        <SelectTrigger
          id="automation-trigger"
          size="lg"
          className="h-9 w-full min-w-0 justify-between rounded-xl"
          aria-label="Trigger"
          data-testid="automation-trigger-select"
        >
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="schedule" data-testid="automation-trigger-schedule">
            {CHOICE_LABEL.schedule}
          </SelectItem>
          <SelectItem value="rrule" data-testid="automation-trigger-rrule">
            {CHOICE_LABEL.rrule}
          </SelectItem>
          <SelectItem value="manual" data-testid="automation-trigger-manual">
            {CHOICE_LABEL.manual}
          </SelectItem>
          {AUTOMATION_EVENT_TRIGGER_KINDS.map((kind) => (
            <SelectItem key={kind} value={kind} disabled={!eventsAllowed} data-testid={`automation-trigger-${kind}`}>
              {CHOICE_LABEL[kind]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {!eventsAllowed ? (
        <p className="text-ui-sm text-foreground-subtle">Event triggers are available for local projects.</p>
      ) : null}
    </div>
  );
}

export function AutomationEventTriggerFields({
  draft,
  problem,
  fieldClassName,
  activity,
  webhookDeliveries,
  onChange,
  onUsePrompt,
  automationId,
  webhookPort,
}: {
  draft: AutomationTriggerDraft;
  problem: string | null;
  fieldClassName: string;
  /** Events a saved automation handled, newest first. */
  activity?: readonly OrvletAutomationEventActivity[];
  webhookDeliveries?: readonly import("@orvlet/shared").WebhookDelivery[];
  onChange: (draft: AutomationTriggerDraft) => void;
  /** Replaces the automation's prompt (the pull request review template). */
  onUsePrompt?: (prompt: string) => void;
  /** Saved automation id, for the webhook address. */
  automationId?: string;
  webhookPort?: number;
}) {
  if (!isEventTriggerChoice(draft.kind)) return null;
  return (
    <div className={fieldClassName} data-testid="automation-event-trigger-fields">
      {draft.kind === "comment-command" ? (
        <CommentCommandFields draft={draft} activity={activity ?? []} onChange={onChange} />
      ) : draft.kind === "pull-request-opened" ? (
        <PullRequestFields draft={draft} activity={activity ?? []} onChange={onChange} {...(onUsePrompt ? { onUsePrompt } : {})} />
      ) : draft.kind === "script-watcher" ? (
        <ScriptWatcherFields draft={draft} activity={activity ?? []} onChange={onChange} />
      ) : draft.kind === "github-pull-request-webhook" ? (
        <GitHubWebhookFields draft={draft} activity={activity ?? []} onChange={onChange}
          {...(onUsePrompt ? { onUsePrompt } : {})} {...(automationId ? { automationId } : {})} {...(webhookPort ? { webhookPort } : {})} />
      ) : draft.kind === "webhook" ? (
        <WebhookFields
          draft={draft}
          activity={activity ?? []}
          {...(webhookDeliveries ? { deliveries: webhookDeliveries } : {})}
          onChange={onChange}
          {...(automationId ? { automationId } : {})}
          {...(webhookPort ? { webhookPort } : {})}
        />
      ) : draft.kind === "mcp-event" ? (
        <McpEventFields draft={draft} activity={activity ?? []} onChange={onChange} />
      ) : draft.kind === "mail-message" ? (
        <MailMessageFields draft={draft} activity={activity ?? []} onChange={onChange} />
      ) : draft.kind === "slack-channel-message" ? (
        <SlackChannelMessageFields draft={draft} activity={activity ?? []} onChange={onChange} />
      ) : draft.kind === "linear-label" ? (
        <LinearLabelFields draft={draft} activity={activity ?? []} onChange={onChange} />
      ) : draft.kind === "file-changed" ? (
        <div className="flex flex-col gap-2">
          <div className="flex flex-col gap-1">
            <label className="text-ui-base font-normal leading-5 text-foreground-subtle" htmlFor="automation-trigger-glob">
              Files
            </label>
            <Input
              id="automation-trigger-glob"
              data-testid="automation-trigger-glob"
              value={draft.glob}
              spellCheck={false}
              placeholder="src/**/*.ts"
              className="h-9 rounded-xl"
              onChange={(event) => onChange({ ...draft, glob: event.target.value })}
            />
          </div>
          <div className="flex items-center gap-2">
            <label className="text-ui-base font-normal leading-5 text-foreground-subtle" htmlFor="automation-trigger-debounce">
              Wait for quiet
            </label>
            <Input
              id="automation-trigger-debounce"
              data-testid="automation-trigger-debounce"
              type="number"
              inputMode="numeric"
              min={FILE_CHANGED_DEBOUNCE_LIMITS.min}
              max={FILE_CHANGED_DEBOUNCE_LIMITS.max}
              value={draft.debounceSeconds}
              className="h-8 w-20"
              onChange={(event) => onChange({ ...draft, debounceSeconds: event.target.value })}
            />
            <span className="text-ui-base text-foreground-subtle">seconds</span>
          </div>
          <p className="text-ui-sm text-foreground-subtle">
            Runs once changes stop for this long. Paths are relative to the project; .git, node_modules
            and build output folders are ignored, and changes made by the automation's own run do not
            start it again.
          </p>
        </div>
      ) : (
        <p className="text-ui-sm text-foreground-subtle">
          {draft.kind === "github-checks-failed"
            ? "Runs when checks start failing on the pull request of the project's current branch. It uses GitHub CLI (gh) and checks at the interval in Settings → Automations."
            : "Runs when someone submits a review on the pull request of the project's current branch. It uses GitHub CLI (gh) and checks at the interval in Settings → Automations."}
        </p>
      )}
      {problem ? (
        <p className="text-ui-sm text-destructive" data-testid="automation-trigger-problem">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
