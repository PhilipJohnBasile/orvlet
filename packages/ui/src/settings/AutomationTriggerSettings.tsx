// Settings → Automations: "Pull requests and triggers" (specs/pull-request-watch.md "Settings",
// specs/automation-triggers.md). The Local Host's watch service owns these values.
import { useEffect, useState } from "react";
import {
  AUTOMATION_WEBHOOK_PORT_LIMITS,
  PULL_REQUEST_WATCH_ATTEMPT_LIMITS,
  PULL_REQUEST_WATCH_POLL_LIMITS,
  type PullRequestWatchSettings,
} from "@orvlet/shared";
import { AlarmClock } from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { useLocalManagedPolicy } from "@/hooks/useLocalManagedPolicy.js";
import { requestAutomationsOpen } from "@/lib/automationsNavigation.js";
import { getErrorMessage } from "@/lib/errorMessage.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";
import { Switch } from "@/components/ui/switch.js";

function NumberSetting({
  id,
  value,
  min,
  max,
  unit,
  disabled,
  onCommit,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  unit: string;
  disabled: boolean;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => setDraft(String(value)), [value]);
  const parsed = Number(draft);
  const invalid = !Number.isInteger(parsed) || parsed < min || parsed > max;
  const commit = () => {
    if (!disabled && !invalid && parsed !== value) onCommit(parsed);
    if (invalid) setDraft(String(value));
  };
  return (
    <div className="flex items-center gap-2">
      <Input
        id={id}
        data-testid={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        className="h-8 w-24"
        value={draft}
        disabled={disabled}
        aria-invalid={invalid}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={commit}
        onKeyDown={(event) => {
          if (event.key === "Enter") commit();
        }}
      />
      <span className="text-ui-base text-foreground-subtle">{unit}</span>
    </div>
  );
}

export function AutomationTriggerSettings({ onOpenAutomations }: { onOpenAutomations?: () => void }) {
  const webhookPolicy = useLocalManagedPolicy("webhookIntake");
  const service = useOptionalBaseWorkspaceServices()?.pullRequestWatchService ?? null;
  const [settings, setSettings] = useState<PullRequestWatchSettings | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!service) return;
    let disposed = false;
    service.getSettings().then(
      (next) => {
        if (!disposed) setSettings(next);
      },
      (nextError: unknown) => {
        if (!disposed) setError(getErrorMessage(nextError));
      },
    );
    return () => {
      disposed = true;
    };
  }, [service]);

  const save = async (patch: Partial<PullRequestWatchSettings>) => {
    if (!service || (patch.webhookPort !== undefined && !webhookPolicy.allowed)) return;
    setSaving(true);
    try {
      const next = await service.updateSettings(patch);
      setSettings(next);
      toast("Saved.");
    } catch (nextError) {
      toast(getErrorMessage(nextError), { variant: "warning" });
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="space-y-3" data-testid="automation-trigger-settings">
      <div className="flex flex-wrap items-start gap-3">
        <div className="min-w-0 flex-1 basis-80">
          <h3 className="text-ui-lg font-semibold text-foreground">Pull requests and triggers</h3>
          <p className="mt-1 text-ui-base leading-6 text-foreground-subtle">
            Orvlet checks GitHub only while a pull request is watched (Git pane → Watch this PR) or
            an automation uses a GitHub trigger. Requests go from this computer to GitHub through
            GitHub CLI or your saved token.
          </p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            requestAutomationsOpen();
            onOpenAutomations?.();
          }}
          data-testid="settings-open-automations"
        >
          <AlarmClock />
          Open Automations
        </Button>
      </div>
      {!service ? (
        <p className="text-ui-base text-foreground-subtle">These settings belong to this computer's Local Host.</p>
      ) : error ? (
        <p role="alert" className="text-ui-base text-destructive">
          {error}
        </p>
      ) : (
        <SettingsGroupCard>
          <SettingsRow
            label="Check GitHub every"
            description={`How often watched pull requests and GitHub triggers are checked (${PULL_REQUEST_WATCH_POLL_LIMITS.min}–${PULL_REQUEST_WATCH_POLL_LIMITS.max} seconds).`}
            control={
              <NumberSetting
                id="pr-watch-poll-interval"
                value={settings?.pollIntervalSeconds ?? 60}
                min={PULL_REQUEST_WATCH_POLL_LIMITS.min}
                max={PULL_REQUEST_WATCH_POLL_LIMITS.max}
                unit="seconds"
                disabled={!settings || saving}
                onCommit={(value) => void save({ pollIntervalSeconds: value })}
              />
            }
          />
          <SettingsRow
            label="Stop after"
            description="Follow-ups a watched pull request sends for one kind of problem (failing CI, review comments or conflicts) before it stops and notifies you."
            control={
              <NumberSetting
                id="pr-watch-max-attempts"
                value={settings?.maxAttempts ?? 3}
                min={PULL_REQUEST_WATCH_ATTEMPT_LIMITS.min}
                max={PULL_REQUEST_WATCH_ATTEMPT_LIMITS.max}
                unit="attempts"
                disabled={!settings || saving}
                onCommit={(value) => void save({ maxAttempts: value })}
              />
            }
          />
          <SettingsRow
            label="Local webhook port"
            description="Automations with the webhook trigger listen on 127.0.0.1 at this port while they are enabled. Only this computer can reach it."
            detail={webhookPolicy.statusMessage ? (
              <p role="status" className="text-ui-base text-foreground-subtle" data-testid="automation-webhook-managed">
                {webhookPolicy.statusMessage}
              </p>
            ) : null}
            control={
              <NumberSetting
                id="automation-webhook-port"
                value={settings?.webhookPort ?? 47811}
                min={AUTOMATION_WEBHOOK_PORT_LIMITS.min}
                max={AUTOMATION_WEBHOOK_PORT_LIMITS.max}
                unit="port"
                disabled={!settings || saving || !webhookPolicy.allowed}
                onCommit={(value) => void save({ webhookPort: value })}
              />
            }
          />
          {/* specs/task-quick-actions.md §2 */}
          <SettingsRow
            label="Auto-archive after PR merge or close"
            description="Archive a finished task once its pull request merges or closes. It applies to pull requests the task created with gh pr create (Orvlet then checks their status, nothing more) and is the default for pull requests you watch; each watch can change it in the Git pane. A task that is running, has uncommitted changes or was created by an automation is never archived automatically."
            control={
              <Switch
                checked={settings?.autoArchiveOnPrEnd === true}
                disabled={!settings || saving}
                onCheckedChange={(checked) => void save({ autoArchiveOnPrEnd: checked })}
                aria-label="Auto-archive after PR merge or close"
                data-testid="pr-watch-auto-archive-default"
              />
            }
          />
        </SettingsGroupCard>
      )}
      <p className="text-ui-base leading-6 text-foreground-subtle">
        Automations can also start when CI checks fail, when a review is submitted, when files change,
        when a pull request is opened, when a watcher script reports, or when the local webhook is
        called. Choose the trigger in the automation's editor.
      </p>
    </section>
  );
}
