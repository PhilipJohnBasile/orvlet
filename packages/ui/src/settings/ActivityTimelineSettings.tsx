// Settings → Computer Use → "Activity timeline" (specs/browser-pane-refresh-2026-10.md, row 1829):
// the opt-in switch, the apps and sites the user includes, pause, the searchable timeline and
// memories for review, and delete controls. Everything stays on this Mac.
import { useCallback, useEffect, useState } from "react";
import type { ActivityDeleteScope, ActivityTimelineView } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import { Switch } from "@/components/ui/switch.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { SettingsGroupCard, SettingsRow } from "@/settings/SettingsPageParts.js";

export function useActivityTimelineView(text: string): ActivityTimelineView | null {
  const timeline = useOptionalPlatform()?.activityTimeline;
  const [view, setView] = useState<ActivityTimelineView | null>(null);
  const refresh = useCallback(() => {
    if (!timeline) return;
    timeline.view({ text, limit: 200 }).then(setView, (error: unknown) => logger.warn("[activity-timeline] reading failed", error));
  }, [text, timeline]);
  useEffect(() => {
    refresh();
    return timeline?.onChanged(refresh);
  }, [refresh, timeline]);
  return view;
}

function ListEditor({ label, placeholder, values, testId, onChange }: { label: string; placeholder: string; values: string[]; testId: string; onChange: (values: string[]) => void }) {
  const [draft, setDraft] = useState("");
  const add = () => {
    const value = draft.trim();
    if (!value) return;
    onChange([...values, value]);
    setDraft("");
  };
  return (
    <div className="space-y-2" data-testid={testId}>
      <div className="flex items-center gap-2">
        <Input
          aria-label={label}
          placeholder={placeholder}
          value={draft}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              add();
            }
          }}
        />
        <Button type="button" size="sm" variant="outline" disabled={!draft.trim()} onClick={add}>
          Include
        </Button>
      </div>
      <ul className="flex flex-wrap gap-1">
        {values.map((value) => (
          <li key={value} className="flex items-center gap-1 rounded-md border border-border px-2 py-0.5 text-ui-sm">
            <span>{value}</span>
            <button type="button" aria-label={`Remove ${value}`} className="text-foreground-subtle hover:text-foreground" onClick={() => onChange(values.filter((entry) => entry !== value))}>
              ×
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

function formatTime(at: number): string {
  return new Date(at).toLocaleString();
}

export function ActivityTimelineSettingsGroup() {
  const timeline = useOptionalPlatform()?.activityTimeline;
  const [query, setQuery] = useState("");
  const view = useActivityTimelineView(query);
  if (!timeline) return null;
  const policy = view?.state.policy;
  const set = (patch: Parameters<typeof timeline.setPolicy>[0]) => void timeline.setPolicy(patch).catch((error: unknown) => logger.warn("[activity-timeline] saving failed", error));
  const remove = (scope: ActivityDeleteScope) => void timeline.delete(scope).catch((error: unknown) => logger.warn("[activity-timeline] deleting failed", error));
  const hour = 3_600_000;
  return (
    <section className="space-y-3" data-testid="settings-activity-timeline">
      <div className="text-ui-base font-medium text-foreground-subtle">Activity timeline</div>
      <SettingsGroupCard>
        <SettingsRow
          label="Record an activity timeline"
          description="Off by default. When on, Orvlet records when the apps and websites you include below were used, on this Mac only, and builds a searchable timeline and memories from it. It stores names, window or page titles and times: no screen content, typed text or page content, and nothing is sent anywhere."
          control={
            <Switch
              aria-label="Record an activity timeline"
              data-testid="settings-activity-enabled"
              checked={policy?.enabled === true}
              disabled={!policy}
              onCheckedChange={(checked) => set({ enabled: checked })}
            />
          }
          detail={
            <div className="flex items-center gap-2 text-ui-sm text-foreground-subtle" data-testid="settings-activity-status">
              <span>
                {!policy?.enabled
                  ? "Off. Nothing is recorded."
                  : policy.paused
                    ? "Paused. Nothing is recorded until you resume."
                    : view?.state.recording
                      ? `Recording. ${view.state.eventCount} entries so far.`
                      : "On, but no app or website is included yet."}
              </span>
              {policy?.enabled ? (
                <Button type="button" size="xs" variant="outline" data-testid="settings-activity-pause" onClick={() => set({ paused: !policy.paused })}>
                  {policy.paused ? "Resume" : "Pause"}
                </Button>
              ) : null}
            </div>
          }
        />
        <SettingsRow
          label="Apps to include"
          description="App names or bundle ids. Only these apps are recorded, and only while they are in front. Password managers and Keychain Access are never recorded."
          controlLayout="wide"
          control={<ListEditor label="App to include" placeholder="Xcode" testId="settings-activity-apps" values={policy?.includedApps ?? []} onChange={(includedApps) => set({ includedApps })} />}
        />
        <SettingsRow
          label="Websites to include"
          description="Only pages you open in your own built-in browser tabs on these sites (and their subdomains) are recorded. Agent tabs and temporary sessions never are."
          controlLayout="wide"
          control={<ListEditor label="Website to include" placeholder="docs.example.com" testId="settings-activity-sites" values={policy?.includedSites ?? []} onChange={(includedSites) => set({ includedSites })} />}
        />
        <SettingsRow
          label="Keep entries for (days)"
          control={
            <Input
              type="number"
              min={1}
              max={365}
              aria-label="Keep entries for (days)"
              value={policy?.retentionDays ?? 30}
              onChange={(event) => {
                const value = Math.round(Number(event.target.value));
                if (Number.isFinite(value) && value >= 1 && value <= 365) set({ retentionDays: value });
              }}
            />
          }
        />
        <SettingsRow
          label="Review"
          description="Search the timeline and the memories derived from it."
          controlLayout="wide"
          control={<Input type="search" aria-label="Search the timeline" data-testid="settings-activity-search" placeholder="Search" value={query} onChange={(event) => setQuery(event.target.value)} />}
          detail={
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-1" data-testid="settings-activity-delete">
                <span className="text-ui-sm text-foreground-subtle">Delete</span>
                <Button type="button" size="xs" variant="outline" data-testid="settings-activity-delete-hour" onClick={() => remove({ kind: "since", since: Date.now() - hour })}>Last hour</Button>
                <Button type="button" size="xs" variant="outline" data-testid="settings-activity-delete-day" onClick={() => remove({ kind: "since", since: Date.now() - 24 * hour })}>Last 24 hours</Button>
                <Button type="button" size="xs" variant="outline" data-testid="settings-activity-delete-all" onClick={() => remove({ kind: "all" })}>Everything</Button>
              </div>
              <div>
                <div className="text-ui-sm font-medium text-foreground">Memories</div>
                {view && view.memories.length === 0 ? <p className="text-ui-sm text-foreground-subtle">Nothing yet.</p> : null}
                <ul className="space-y-1" data-testid="settings-activity-memories">
                  {(view?.memories ?? []).slice(0, 50).map((memory) => (
                    <li key={memory.id} className="flex items-center justify-between gap-3 text-ui-sm">
                      <span className="min-w-0 flex-1 truncate" title={memory.text}>{memory.day}: {memory.text}</span>
                      <Button type="button" size="xs" variant="ghost" onClick={() => remove({ kind: "source", source: memory.source })}>Forget {memory.source}</Button>
                    </li>
                  ))}
                </ul>
              </div>
              <div>
                <div className="text-ui-sm font-medium text-foreground">Timeline</div>
                <ul className="space-y-1" data-testid="settings-activity-events">
                  {(view?.events ?? []).slice(0, 100).map((event) => (
                    <li key={event.id} className="flex items-center justify-between gap-3 text-ui-sm">
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-foreground" title={event.url ?? event.source}>{event.kind === "app-focus" ? "App" : "Site"}: {event.source}{event.title ? ` · ${event.title}` : ""}</span>
                        <span className="block truncate text-foreground-subtle">{formatTime(event.at)}{event.count > 1 ? ` · ${event.count} visits` : ""}</span>
                      </span>
                      <Button type="button" size="xs" variant="ghost" onClick={() => remove({ kind: "event", id: event.id })}>Delete</Button>
                    </li>
                  ))}
                </ul>
              </div>
            </div>
          }
        />
      </SettingsGroupCard>
    </section>
  );
}
