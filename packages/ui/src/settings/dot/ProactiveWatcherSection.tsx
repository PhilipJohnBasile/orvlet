// Settings → Bot → Proactive watcher (specs/proactive-watcher.md, row 1757). Off until the user
// turns it on; the interval, morning hour, topics and Work chat room are the user's.
import { useEffect, useState } from "react";
import type { ProactiveWatcherActionStatusView, ProactiveWatcherPendingAction } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select.js";
import { Switch } from "@/components/ui/switch.js";
import { toast } from "@/components/ui/toast.js";
import { useProactiveWatcher } from "@/hooks/useProactiveWatcher.js";
import { logger } from "@/logger.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsFormTextarea } from "@/settings/SettingsFormTextarea.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

const INTERVALS = [1, 2, 3, 4, 6, 8, 12, 24] as const;

function timeText(value: number | undefined): string {
  return value ? new Date(value).toLocaleString() : "never";
}

export function ProactiveWatcherSection() {
  const watcher = useProactiveWatcher();
  if (watcher.unavailable) return null;
  const file = watcher.view?.file ?? null;
  if (!file) {
    return (
      <SettingsSubsection title="Proactive watcher" description="Off until you turn it on. It checks your connected sources and sends one morning brief to Work chat.">
        <p className="text-ui-base text-foreground-subtle" data-testid="settings-proactive-watcher-off">
          Turn it on below. Nothing is checked while it is off.
        </p>
        <div className="flex justify-end">
          <Button
            variant="secondary"
            onClick={() => {
              void withToast(() => watcher.update({ enabled: true, topics: ["important"], intervalHours: 6, morningHour: 9 }), "The proactive watcher is on.");
            }}
          >
            Turn on
          </Button>
        </div>
      </SettingsSubsection>
    );
  }
  return <ProactiveWatcherForm key={file.updatedAt} watcher={watcher} />;
}

async function withToast(action: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await action();
    if (success) toast(success);
    return true;
  } catch (error) {
    logger.warn("[proactive-watcher] action failed", { error: error instanceof Error ? error.message : String(error) });
    toast(error instanceof Error ? error.message : "That did not work.", { variant: "warning" });
    return false;
  }
}

function pendingActionDetail(
  action: ProactiveWatcherPendingAction,
  status?: ProactiveWatcherActionStatusView,
): string | null {
  if (action.target?.type === "account_mail") {
    const sender = status?.senderIdentity ?? action.target.accountIdentity;
    const fromPrefix = sender ? `From: ${sender} · ` : "";
    const cc = action.target.cc && action.target.cc.length > 0 ? ` · Cc: ${action.target.cc.join(", ")}` : "";
    return `${fromPrefix}Account: ${action.target.accountLabel} · To: ${action.target.to.join(", ")}${cc} · Subject: ${action.target.subject} · Body: ${action.target.body}`;
  }
  if (action.target?.type === "account_slack") {
    const sender = status?.senderIdentity ?? action.target.accountIdentity;
    const senderPrefix = sender ? `Sender: ${sender} · ` : "";
    return `${senderPrefix}Account: ${action.target.accountLabel} · Channel: #${action.target.channelLabel} (${action.target.channel}) · Message: ${action.target.text}`;
  }
  if (action.kind === "send" && action.body) {
    const roomLabel = action.origin ? `Work chat room (${action.origin.roomId})` : "Work chat room";
    return `${roomLabel} · Message: ${action.body}`;
  }
  if (action.kind === "pay" || action.kind === "sign" || action.kind === "delete") {
    const verb = action.kind === "pay" ? "pays" : action.kind === "sign" ? "signs" : "deletes";
    return `Kind: ${action.kind} · Manual confirmation only; Orvlet never ${verb} automatically.`;
  }
  return null;
}

function ProactiveWatcherForm({ watcher }: { watcher: ReturnType<typeof useProactiveWatcher> }) {
  const file = watcher.view!.file!;
  const sources = watcher.view?.sources ?? [];
  const [enabled, setEnabled] = useState(file.enabled);
  const [intervalHours, setIntervalHours] = useState(file.intervalHours);
  const [morningHour, setMorningHour] = useState(file.morningHour);
  const [topics, setTopics] = useState(file.topics.join("\n"));
  const [disabledSources, setDisabledSources] = useState<string[]>(file.disabledSources ?? []);
  const [roomId, setRoomId] = useState(file.room?.roomId ?? "");
  const [roomDirty, setRoomDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (!watcher.view?.file) return;
    setEnabled(watcher.view.file.enabled);
    setIntervalHours(watcher.view.file.intervalHours);
    setMorningHour(watcher.view.file.morningHour);
    setTopics(watcher.view.file.topics.join("\n"));
    setDisabledSources(watcher.view.file.disabledSources ?? []);
    setRoomId(watcher.view.file.room?.roomId ?? "");
    setRoomDirty(false);
  }, [watcher.view?.file?.updatedAt]);
  const roomOptions = watcher.rooms;
  const selectedRoom = roomOptions.find((room) => room.id === roomId);
  const toggleSource = (sourceId: string, sourceEnabled: boolean) => {
    setDisabledSources((current) =>
      sourceEnabled ? current.filter((id) => id !== sourceId) : current.includes(sourceId) ? current : [...current, sourceId],
    );
  };
  const save = async () => {
    setSaving(true);
    await withToast(
      () =>
        watcher.update({
          enabled,
          intervalHours,
          morningHour,
          topics: topics.split("\n").map((topic) => topic.trim()).filter(Boolean),
          disabledSources,
          room:
            !roomDirty && file.room
              ? file.room
              : selectedRoom
                ? {
                    workspacePath: selectedRoom.workspacePath,
                    ...(selectedRoom.workspaceIdentity ? { workspaceIdentity: selectedRoom.workspaceIdentity } : {}),
                    roomId: selectedRoom.id,
                  }
                : null,
        }),
      "The proactive watcher was saved.",
    );
    setSaving(false);
  };
  return (
    <SettingsSubsection title="Proactive watcher" description="One check on your interval, one morning brief of the items that need attention. Nothing is sent, paid, signed or deleted without your approval.">
      {watcher.view?.error ? <p role="alert" className="text-ui-base text-destructive">{watcher.view.error}</p> : null}
      <SettingsRow label="On" description="Off by default. While off, no source is checked and no brief is sent." control={<Switch checked={enabled} disabled={saving} aria-label="Proactive watcher on" onCheckedChange={setEnabled} />} />
      <SettingsRow
        label="Check every"
        control={
          <Select value={String(intervalHours)} onValueChange={(value) => setIntervalHours(Number(value))}>
            <SelectTrigger aria-label="Check interval"><SelectValue /></SelectTrigger>
            <SelectContent>{INTERVALS.map((hours) => <SelectItem key={hours} value={String(hours)}>{hours} hour{hours === 1 ? "" : "s"}</SelectItem>)}</SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Morning brief from"
        control={
          <Select value={String(morningHour)} onValueChange={(value) => setMorningHour(Number(value))}>
            <SelectTrigger aria-label="Morning hour"><SelectValue /></SelectTrigger>
            <SelectContent>{Array.from({ length: 24 }, (_, hour) => <SelectItem key={hour} value={String(hour)}>{`${String(hour).padStart(2, "0")}:00`}</SelectItem>)}</SelectContent>
          </Select>
        }
      />
      <SettingsRow
        label="Topics"
        description="One per line. Only items that mention one of these are briefed."
        control={null}
        detail={<SettingsFormTextarea className="w-full" rows={3} value={topics} disabled={saving} aria-label="Watcher topics" onChange={(event) => setTopics(event.target.value)} />}
      />
      {sources.length > 0 ? (
        <SettingsRow
          label="Connected sources"
          description="Choose which registered local helpers and project accounts are checked."
          control={null}
          detail={
            <div className="space-y-1.5" data-testid="settings-proactive-watcher-sources">
              {sources.map((source) => {
                const sourceEnabled = !disabledSources.includes(source.id);
                return (
                  <div key={source.id} className="flex items-center justify-between gap-3 rounded-md bg-surface px-2 py-1.5">
                    <span className="text-ui-base">{source.label}</span>
                    <Switch
                      checked={sourceEnabled}
                      disabled={saving}
                      aria-label={`Check ${source.label}`}
                      onCheckedChange={(checked) => toggleSource(source.id, checked)}
                    />
                  </div>
                );
              })}
            </div>
          }
        />
      ) : null}
      <SettingsRow
        label="Work chat room"
        description={roomOptions.length === 0 ? "Open Work chat in a local project to create a room first." : "The brief is posted by Orvlet in this room."}
        control={
          <Select
            value={roomId}
            onValueChange={(value) => {
              setRoomId(value);
              setRoomDirty(true);
            }}
          >
            <SelectTrigger aria-label="Brief room"><SelectValue placeholder="Choose a room" /></SelectTrigger>
            <SelectContent>{roomOptions.map((room) => <SelectItem key={room.id} value={room.id}>{`${room.title} (${room.channel})`}</SelectItem>)}</SelectContent>
          </Select>
        }
      />
      <div className="flex items-center justify-between gap-3">
        <p className="text-ui-caption text-foreground-subtle" data-testid="settings-proactive-watcher-status">
          Last check: {timeText(file.lastCheckAt)} · Last brief: {file.lastBriefDate ?? "none"}
        </p>
        <div className="flex gap-2">
          <Button variant="secondary" disabled={saving} onClick={() => void withToast(() => watcher.checkNow(), "Checked.")}>Check now</Button>
          <Button disabled={saving} onClick={() => void save()}>Save</Button>
        </div>
      </div>
      {watcher.view?.attention ? (
        <div className="space-y-2" data-testid="settings-proactive-watcher-attention">
          <p className="text-ui-base font-medium">What needs attention</p>
          <p className="text-ui-caption text-foreground-subtle" data-testid="settings-proactive-watcher-accuracy">
            {watcher.view.attention.accuracy === null
              ? "Rated on this Mac from cues until you rate brief items. Nothing is uploaded."
              : `Agrees with ${Math.round(watcher.view.attention.accuracy * 100)}% of your ${watcher.view.attention.examples} ratings (${watcher.view.attention.useful} useful, ${watcher.view.attention.dismissed} not useful). Scored on this Mac.`}
          </p>
          {watcher.view.attention.recent.slice(0, 8).map((item) => (
            <div key={item.id} className="flex items-center justify-between gap-3 rounded-md bg-surface px-2 py-1.5" data-testid="settings-proactive-watcher-recent">
              <span className="min-w-0 truncate text-ui-base" title={item.reasons.join(", ")}>{`[${item.source}] ${item.title}`}</span>
              <span className="shrink-0 text-ui-caption text-foreground-subtle">{`${Math.round(item.score * 100)}%`}</span>
              {item.rating ? (
                <span className="shrink-0 text-ui-caption text-foreground-subtle">{item.rating === "useful" ? "Rated useful" : "Rated not useful"}</span>
              ) : (
                <div className="flex shrink-0 gap-2">
                  <Button variant="secondary" data-testid="settings-proactive-watcher-not-useful" onClick={() => void withToast(() => watcher.rateItem(item.id, false), "Noted.")}>Not useful</Button>
                  <Button variant="secondary" data-testid="settings-proactive-watcher-useful" onClick={() => void withToast(() => watcher.rateItem(item.id, true), "Noted.")}>Useful</Button>
                </div>
              )}
            </div>
          ))}
        </div>
      ) : null}
      {file.pendingActions.length > 0 ? (
        <div className="space-y-2" data-testid="settings-proactive-watcher-actions">
          <p className="text-ui-base font-medium">Waiting for your approval</p>
          {file.pendingActions.map((action) => {
            const status = watcher.view?.actionStatuses?.[action.id];
            const detail = pendingActionDetail(action, status);
            return (
              <div key={action.id} className="flex items-start justify-between gap-3 rounded-md bg-surface px-2 py-1.5" data-testid="settings-proactive-watcher-action-row">
                <div className="min-w-0 space-y-0.5">
                  <span className="block text-ui-base">{action.summary}</span>
                  {detail ? (
                    <p className="text-ui-caption text-foreground-subtle" data-testid="settings-proactive-watcher-action-detail">
                      {detail}
                    </p>
                  ) : null}
                  {status?.warning ? (
                    <p role="alert" className="text-ui-caption text-destructive" data-testid="settings-proactive-watcher-action-warning">
                      {status.warning}
                    </p>
                  ) : null}
                </div>
                <div className="flex shrink-0 gap-2">
                  <Button variant="secondary" onClick={() => void withToast(() => watcher.answer(action.id, false), "Declined.")}>Decline</Button>
                  <Button onClick={() => void withToast(() => watcher.answer(action.id, true), "Approved.")}>Approve</Button>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}
    </SettingsSubsection>
  );
}
