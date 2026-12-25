import { useState } from "react";
import { DOT_ABOUT_MAX_LENGTH, DOT_NAME_MAX_LENGTH, DOT_RESEARCH_DEFAULT_HOURS } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useDot, type DotState } from "@/hooks/useDot.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { DotActivity } from "./DotActivity.js";
import { ProactiveWatcherSection } from "./ProactiveWatcherSection.js";
import type { CreateTaskRequest } from "@/app-shell/types.js";
import { aboutRemaining, charactersLeft, describeDotStatus, intervalChoices, parseGoalsText } from "./dotSectionModel.js";

/**
 * Settings → Bot (specs/dots.md): the user's named personal agent, its read-only proactive
 * research, and the Activity of that research. Everything is off until the user turns it on.
 */
export function DotSection({ onCreateTask }: { onCreateTask?: (request?: CreateTaskRequest) => void } = {}) {
  const dot = useDot();
  if (dot.unavailable) {
    return (
      <p className="text-ui-base text-foreground-subtle" data-testid="settings-dot-unavailable">
        Your bot is available in the Orvlet desktop app with a local workspace host.
      </p>
    );
  }
  if (!dot.view) {
    return <p className="text-ui-base text-foreground-subtle">{dot.loadError ?? "Loading…"}</p>;
  }
  const status = describeDotStatus(dot.view);
  return (
    <div className="space-y-8" data-testid="settings-dot">
      <div className="space-y-1">
        <p className="text-ui-base leading-6 text-foreground-subtle">
          A bot is one personal agent with your goals, standards and voice. It runs only on this Mac,
          through the models you configured, while Orvlet is open. Its tasks follow the same approvals
          and rules as every other task.
        </p>
        <p className="text-ui-base font-medium text-foreground" data-testid="settings-dot-status" data-status={status.kind}>
          {status.text}
        </p>
        {dot.view.error ? (
          <p role="alert" className="text-ui-base text-destructive">
            {`${dot.view.error} Nothing is changed until you fix or remove ${dot.view.filePath}.`}
          </p>
        ) : null}
      </div>
      {/* Keyed by the saved version, so a save (here or in another window) resets the form. */}
      <DotProfileForm key={dot.view.settings?.updatedAt ?? "new"} dot={dot} />
      {dot.view.settings ? <DotResearchForm dot={dot} /> : null}
      <ProactiveWatcherSection />
      {dot.view.settings ? <DotActivity dot={dot} {...(onCreateTask ? { onCreateTask } : {})} /> : null}
    </div>
  );
}

async function withToast(action: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await action();
    if (success) toast(success);
    return true;
  } catch (error) {
    logger.warn("[dots] action failed", { error: error instanceof Error ? error.message : String(error) });
    toast(error instanceof Error ? error.message : "That did not work.", { variant: "warning" });
    return false;
  }
}

function DotProfileForm({ dot }: { dot: DotState }) {
  const settings = dot.view?.settings ?? null;
  const [enabled, setEnabled] = useState(settings?.enabled ?? false);
  const [name, setName] = useState(settings?.name ?? "");
  const [about, setAbout] = useState(settings?.about ?? "");
  const [goals, setGoals] = useState(settings?.goals.map((goal) => goal.text).join("\n") ?? "");
  const [saving, setSaving] = useState(false);
  const parsedGoals = parseGoalsText(goals);
  const blocked = Boolean(dot.view?.error) || saving;

  const save = async () => {
    if (parsedGoals.error) return;
    setSaving(true);
    await withToast(
      () => dot.run((service) => service.saveProfile({ enabled, name: name.trim(), about: about.trim(), goals: parsedGoals.goals })),
      settings ? "Your bot was saved." : "Your bot is set up.",
    );
    setSaving(false);
  };

  return (
    <SettingsSubsection title="Your bot" description="Name it and tell it what you are working toward.">
        <SettingsRow
          label="On"
          description="Off by default. While off, no bot task starts and no research runs."
          control={<Switch checked={enabled} disabled={blocked} aria-label="Bot on" data-testid="settings-dot-enabled" onCheckedChange={setEnabled} />}
        />
        <SettingsRow
          label="Name"
          controlLayout="wide"
          control={
            <Input value={name} maxLength={DOT_NAME_MAX_LENGTH} disabled={blocked} aria-label="Bot name" data-testid="settings-dot-name" placeholder="For example Juniper" onChange={(event) => setName(event.target.value)} />
          }
        />
        <SettingsRow
          label="Goals"
          description={parsedGoals.error ?? `One goal per line. ${charactersLeft(parsedGoals.remaining)}.`}
          control={null}
          detail={
            <SettingsFormTextarea className="w-full" value={goals} rows={4} disabled={blocked} aria-label="Bot goals" data-testid="settings-dot-goals" onChange={(event) => setGoals(event.target.value)} />
          }
        />
        <SettingsRow
          label="Standards and voice"
          description={`How it should work and write, for example the tone, spelling and what a finished result looks like. ${charactersLeft(aboutRemaining(about))}.`}
          control={null}
          detail={
            <SettingsFormTextarea className="w-full" value={about} rows={4} maxLength={DOT_ABOUT_MAX_LENGTH} disabled={blocked} aria-label="Bot standards and voice" data-testid="settings-dot-about" onChange={(event) => setAbout(event.target.value)} />
          }
        />
      <div className="flex flex-wrap items-center justify-end gap-3 border-t border-border px-4 py-3">
        {settings ? (
          <p className="mr-auto min-w-0 text-ui-sm text-foreground-subtle">
            {`Start a task with ${settings.name} from the composer's Profile menu.`}
          </p>
        ) : null}
        <Button data-testid="settings-dot-save" disabled={blocked || !name.trim() || Boolean(parsedGoals.error)} onClick={() => void save()}>
          {settings ? "Save" : "Set up bot"}
        </Button>
      </div>
    </SettingsSubsection>
  );
}

function DotResearchForm({ dot }: { dot: DotState }) {
  const settings = dot.view!.settings!;
  const research = settings.research;
  const [busy, setBusy] = useState(false);
  const blocked = Boolean(dot.view?.error) || busy;
  const update = async (
    next: Partial<{ enabled: boolean; intervalHours: number; allowWeb: boolean; allowPersonalData: boolean }>,
  ) => {
    setBusy(true);
    await withToast(() =>
      dot.run((service) =>
        service.setResearch({
          enabled: next.enabled ?? research.enabled,
          intervalHours: next.intervalHours ?? research.intervalHours ?? DOT_RESEARCH_DEFAULT_HOURS,
          allowWeb: next.allowWeb ?? research.allowWeb,
          allowPersonalData: next.allowPersonalData ?? research.allowPersonalData === true,
        }),
      ),
    );
    setBusy(false);
  };
  return (
    <SettingsSubsection
      title="Proactive research"
      description="When you are not working with it, your bot looks for ways to help with your goals and reports what it found. It has read-only tools only: it cannot change files, send messages, change app content, or control the browser or the computer, and write attempts are denied. It reads its own research folder; reading anything else on this Mac waits for your approval in its task, and files that may contain secrets (keys, .env files, credentials) are never read."
    >
        <SettingsRow
          label="Research in the background"
          description={`Runs in its own research folder (${dot.view!.researchWorkspacePath}) while Orvlet is open and this Mac is awake. Off by default.`}
          control={<Switch checked={research.enabled} disabled={blocked} aria-label="Proactive research" data-testid="settings-dot-research" onCheckedChange={(checked) => void update({ enabled: checked })} />}
        />
        <SettingsRow
          label="How often"
          controlLayout="wide"
          control={
            <Select value={String(research.intervalHours)} disabled={blocked} onValueChange={(value) => void update({ intervalHours: Number(value) })}>
              <SelectTrigger size="lg" className="w-full min-w-0 justify-between" aria-label="Research interval" data-testid="settings-dot-interval">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {intervalChoices(research.intervalHours).map((choice) => (
                  <SelectItem key={choice.hours} value={String(choice.hours)}>
                    {choice.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          }
        />
        <SettingsRow
          label="Use the web"
          description="Lets research search and read web pages. Off keeps it away from the web. No MCP server or extension you added is offered to research."
          control={<Switch checked={research.allowWeb} disabled={blocked} aria-label="Research may use the web" data-testid="settings-dot-web" onCheckedChange={(checked) => void update({ allowWeb: checked })} />}
        />
        <SettingsRow
          label="Read your tasks and connected apps"
          description="Lets research search and read your other tasks and Orvlet's settings, and read the Apple apps you connected in Settings → Connectors. Off by default."
          control={<Switch checked={research.allowPersonalData === true} disabled={blocked} aria-label="Research may read your tasks and connected apps" data-testid="settings-dot-personal-data" onCheckedChange={(checked) => void update({ allowPersonalData: checked })} />}
        />
    </SettingsSubsection>
  );
}
