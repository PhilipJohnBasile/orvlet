// Editor fields of the pull request, watcher script, webhook and MCP event triggers
// (specs/automation-triggers.md "Pull request reviews", "Watcher scripts", "Local webhook",
// "MCP events").
import { useEffect, useState } from "react";
import {
  COMMENT_COMMAND_POLL_LIMITS,
  PULL_REQUEST_REVIEW_PROMPT,
  PULL_REQUEST_TRIGGER_DEFAULT_POLL_SECONDS,
  SCRIPT_WATCHER_INTERVAL_LIMITS,
  type OrvletAutomationEventActivity,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";
import type { WebhookDelivery } from "@orvlet/shared";
import { EventHistory } from "@/settings/AutomationMessageTriggerFields.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import type { AutomationTriggerDraft } from "@/settings/AutomationTriggerFields.js";

const LABEL_CLASSNAME = "text-ui-base font-normal leading-5 text-foreground-subtle";

/** A new random webhook token and its SHA-256; only the hash is saved (specs/automation-triggers.md). */
export async function createWebhookToken(): Promise<{ token: string; tokenHash: string }> {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  const token = `orvwh_${btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)));
  return { token, tokenHash: Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("") };
}


function SecondsField({
  id,
  label,
  value,
  limits,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  limits: { min: number; max: number };
  onChange: (value: string) => void;
}) {
  return (
    <div className="flex items-center gap-2">
      <label className={LABEL_CLASSNAME} htmlFor={id}>
        {label}
      </label>
      <Input
        id={id}
        data-testid={id}
        type="number"
        inputMode="numeric"
        min={limits.min}
        max={limits.max}
        value={value}
        className="h-8 w-24"
        onChange={(event) => onChange(event.target.value)}
      />
      <span className="text-ui-base text-foreground-subtle">seconds</span>
    </div>
  );
}

export function PullRequestFields({
  draft,
  activity,
  onChange,
  onUsePrompt,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
  onUsePrompt?: (prompt: string) => void;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-pull-request">
      <SecondsField
        id="automation-trigger-pr-poll"
        label="Check every"
        value={draft.pollSeconds || String(PULL_REQUEST_TRIGGER_DEFAULT_POLL_SECONDS)}
        limits={COMMENT_COMMAND_POLL_LIMITS}
        onChange={(pollSeconds) => onChange({ ...draft, pollSeconds })}
      />
      <label className="flex items-center gap-2 text-ui-base text-foreground-subtle">
        <Switch
          checked={draft.includeUpdates}
          aria-label="Also review new commits"
          data-testid="automation-trigger-pr-updates"
          onCheckedChange={(includeUpdates) => onChange({ ...draft, includeUpdates })}
        />
        Also review when new commits are pushed
      </label>
      <label className="flex items-center gap-2 text-ui-base text-foreground-subtle">
        <Switch
          checked={draft.includeDrafts}
          aria-label="Include draft pull requests"
          data-testid="automation-trigger-pr-drafts"
          onCheckedChange={(includeDrafts) => onChange({ ...draft, includeDrafts })}
        />
        Include draft pull requests
      </label>
      <p className="text-ui-sm text-foreground-subtle">
        Starts one task per new pull request of this project&apos;s GitHub repository, using GitHub CLI (gh)
        on this Mac while Orvlet runs. Pull requests that were open before the trigger was turned on are
        skipped. Tasks run in Ask before changes: posting a review or comment asks you first.
      </p>
      {onUsePrompt ? (
        <div>
          <Button type="button" size="sm" variant="outline" data-testid="automation-trigger-pr-template" onClick={() => onUsePrompt(PULL_REQUEST_REVIEW_PROMPT)}>
            Use the code and security review prompt
          </Button>
        </div>
      ) : null}
      <EventHistory
        title="Picked up"
        activity={activity}
        describe={(item) => `#${item.number} by @${item.author} · "${item.instruction}"`}
      />
    </div>
  );
}

export function ScriptWatcherFields({
  draft,
  activity,
  onChange,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-script-watcher">
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-script">
          Watcher script
        </label>
        <Input
          id="automation-trigger-script"
          data-testid="automation-trigger-script"
          value={draft.script}
          spellCheck={false}
          placeholder="scripts/watch-main.sh"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, script: event.target.value })}
        />
      </div>
      <SecondsField
        id="automation-trigger-script-interval"
        label="Run every"
        value={draft.intervalSeconds}
        limits={SCRIPT_WATCHER_INTERVAL_LIMITS}
        onChange={(intervalSeconds) => onChange({ ...draft, intervalSeconds })}
      />
      <p className="text-ui-sm text-foreground-subtle">
        Orvlet runs this executable file from the project folder inside the command sandbox, like the
        agent&apos;s commands (at most 60 seconds), while it runs. When the script exits with 0 and prints something, a task starts with that output; no output
        means nothing happened. A failing script is listed in the history. Tasks run in Ask before changes.
      </p>
      <EventHistory title="History" activity={activity} describe={(item) => `"${item.instruction}"`} />
    </div>
  );
}

export function WebhookFields({
  draft,
  activity,
  deliveries,
  onChange,
  automationId,
  webhookPort,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  deliveries?: readonly WebhookDelivery[];
  onChange: (draft: AutomationTriggerDraft) => void;
  automationId?: string;
  webhookPort?: number;
}) {
  const [shownToken, setShownToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const settingsService = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;
  const [storedPort, setStoredPort] = useState<number | null>(null);
  useEffect(() => {
    if (!settingsService || webhookPort) return;
    let active = true;
    settingsService.getSettings().then(
      (settings) => {
        if (active) setStoredPort(settings.webhookPort);
      },
      () => {},
    );
    return () => {
      active = false;
    };
  }, [settingsService, webhookPort]);
  const address = `http://127.0.0.1:${webhookPort ?? storedPort ?? 47811}/automations/${automationId ?? "<saved automation id>"}/run`;
  const create = async () => {
    try {
      const { token, tokenHash } = await createWebhookToken();
      setShownToken(token);
      setError(null);
      onChange({ ...draft, tokenHash });
    } catch (nextError) {
      setError(nextError instanceof Error ? nextError.message : String(nextError));
    }
  };
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-webhook">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" data-testid="automation-trigger-webhook-token" onClick={() => void create()}>
          {draft.tokenHash ? "Rotate token" : "Create token"}
        </Button>
        {draft.tokenHash && !shownToken ? <span className="text-ui-sm text-foreground-subtle">A token is set. Rotating it stops the old token from working once you save.</span> : null}
      </div>
      {shownToken ? (
        <p className="break-all rounded-md bg-surface px-2 py-1 font-mono text-ui-sm text-foreground" data-testid="automation-trigger-webhook-token-value">
          {shownToken}
        </p>
      ) : null}
      {shownToken ? (
        <p className="text-ui-sm text-warning">Copy the token now; Orvlet keeps only its hash and cannot show it again. Save the automation to use it.</p>
      ) : null}
      {error ? <p className="text-ui-sm text-destructive">{error}</p> : null}
      <p className="break-all text-ui-sm text-foreground-subtle">
        POST to <span className="font-mono">{address}</span> with the header{" "}
        <span className="font-mono">Authorization: Bearer &lt;token&gt;</span> and a plain-text or{" "}
        <span className="font-mono">{"{\"text\": \"…\"}"}</span> body (at most 16 KiB). Orvlet listens on this
        computer only (127.0.0.1), only while an enabled automation uses the webhook; browser requests are
        refused. The message is passed to the task as outside text, and tasks run in Ask before changes.
        The port is in Settings → Automations.
      </p>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-webhook-template">Prompt template</label>
        <Textarea id="automation-webhook-template" data-testid="automation-webhook-template" value={draft.webhookPromptTemplate} spellCheck={false}
          placeholder={"Handle {{body.action}} for {{body.issue.title}}"} className="min-h-16 font-mono"
          onChange={(event) => onChange({ ...draft, webhookPromptTemplate: event.target.value })} />
        <p className="text-ui-sm text-foreground-subtle">Use {"{{body.…}}"}, {"{{headers.…}}"}, {"{{query.…}}"}, {"{{body}}"} or {"{{request}}"}. Values are passed as untrusted data. Empty keeps the plain message behaviour.</p>
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-webhook-filters">Filters (JSON)</label>
        <Textarea id="automation-webhook-filters" data-testid="automation-webhook-filters" value={draft.webhookFiltersJson} spellCheck={false}
          placeholder={'[{"path":"body.action","op":"equals","value":"opened"}]'} className="min-h-12 font-mono"
          onChange={(event) => onChange({ ...draft, webhookFiltersJson: event.target.value })} />
        <p className="text-ui-sm text-foreground-subtle">Every filter must match. Operations: equals, notEquals, startsWith, in (a list), exists.</p>
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-webhook-replay-key">Duplicate key template</label>
        <Input id="automation-webhook-replay-key" data-testid="automation-webhook-replay-key" value={draft.webhookReplayKey} spellCheck={false} placeholder="{{body.id}}" className="h-9 font-mono"
          onChange={(event) => onChange({ ...draft, webhookReplayKey: event.target.value })} />
        <p className="text-ui-sm text-foreground-subtle">The same rendered key is ignored for 7 days.</p>
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-webhook-coalesce-key">Coalesce key template</label>
        <Input id="automation-webhook-coalesce-key" data-testid="automation-webhook-coalesce-key" value={draft.webhookCoalesceKey} spellCheck={false} placeholder="{{body.action}}" className="h-9 font-mono"
          onChange={(event) => onChange({ ...draft, webhookCoalesceKey: event.target.value })} />
      </div>
      <SecondsField id="automation-webhook-coalesce-window" label="Coalesce window" value={draft.webhookCoalesceWindowSeconds} limits={{ min: 10, max: 3600 }}
        onChange={(webhookCoalesceWindowSeconds) => onChange({ ...draft, webhookCoalesceWindowSeconds })} />
      {deliveries && deliveries.length > 0 ? (
        <div className="flex flex-col gap-1" data-testid="automation-webhook-deliveries">
          <span className={LABEL_CLASSNAME}>Deliveries</span>
          {deliveries.map((delivery, index) => (
            <p key={`${delivery.at}-${index}`} className="break-all rounded-md bg-surface px-2 py-1 text-ui-sm text-foreground-subtle">
              {new Date(delivery.at).toLocaleString()} · {delivery.status}
              {delivery.reason ? ` · ${delivery.reason}` : ""}
              {delivery.prompt ? ` · ${delivery.prompt.slice(0, 200)}` : ""}
            </p>
          ))}
        </div>
      ) : null}
      <EventHistory title="History" activity={activity} describe={(item) => (item.instruction ? `"${item.instruction}"` : "(no message)")} />
    </div>
  );
}

export function McpEventFields({
  draft,
  activity,
  onChange,
}: {
  draft: AutomationTriggerDraft;
  activity: readonly OrvletAutomationEventActivity[];
  onChange: (draft: AutomationTriggerDraft) => void;
}) {
  return (
    <div className="flex flex-col gap-2" data-testid="automation-trigger-mcp-event">
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-mcp-server">
          MCP server address
        </label>
        <Input
          id="automation-trigger-mcp-server"
          data-testid="automation-trigger-mcp-server"
          value={draft.serverUrl}
          spellCheck={false}
          placeholder="http://127.0.0.1:8123/mcp"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, serverUrl: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-mcp-event-name">
          Event
        </label>
        <Input
          id="automation-trigger-mcp-event-name"
          data-testid="automation-trigger-mcp-event-name"
          value={draft.event}
          spellCheck={false}
          placeholder="issue.created"
          className="h-9 rounded-xl"
          onChange={(event) => onChange({ ...draft, event: event.target.value })}
        />
      </div>
      <div className="flex flex-col gap-1">
        <label className={LABEL_CLASSNAME} htmlFor="automation-trigger-mcp-arguments">
          Arguments (JSON)
        </label>
        <Input
          id="automation-trigger-mcp-arguments"
          data-testid="automation-trigger-mcp-arguments"
          value={draft.argumentsJson}
          spellCheck={false}
          placeholder="{}"
          className="h-9 rounded-xl font-mono"
          onChange={(event) => onChange({ ...draft, argumentsJson: event.target.value })}
        />
      </div>
      <p className="text-ui-sm text-foreground-subtle">
        MCP events need a server that supports events/subscribe with webhook delivery. Orvlet subscribes while the automation is enabled and the server delivers events to the
        local webhook, so only a server on this computer can deliver. Every delivery must carry a valid
        signature; repeated events start nothing. The event is passed to the task as outside text, and
        tasks run in Ask before changes.
      </p>
      <EventHistory title="History" activity={activity} describe={(item) => `"${item.instruction}"`} />
    </div>
  );
}

