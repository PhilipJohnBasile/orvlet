// Sync settings to a remote host (specs/remote-settings-sync.md): the portable groups with the
// settings that differ, one checkbox per group, one Sync that sends a single patch to the remote
// Host's setting service. This Mac's settings are only read.
import { useCallback, useEffect, useState } from "react";
import { Loader2, UploadCloud } from "lucide-react";
import type { RemoteTarget } from "@orvlet/shared";
import {
  REMOTE_SETTINGS_SYNC_GROUPS,
  buildRemoteSettingsPatch,
  syncSettingsToRemoteHost,
  type RemoteSettingsChange,
  type RemoteSettingsSyncGroup,
  type RemoteSettingsSyncPort,
} from "@orvlet/shared/remote-settings-sync";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";

type Phase =
  | { kind: "loading" }
  | { kind: "ready"; changes: RemoteSettingsChange[] }
  | { kind: "syncing"; changes: RemoteSettingsChange[] }
  | { kind: "done"; count: number }
  | { kind: "error"; message: string };

function formatValue(value: unknown): string {
  if (value === undefined) return "—";
  return typeof value === "string" ? value : JSON.stringify(value);
}

export function formatRemoteSettingsTarget(remoteTarget: RemoteTarget | null | undefined): string {
  if (!remoteTarget) return "";
  if (remoteTarget.kind === "ssh") {
    return `${remoteTarget.username}@${remoteTarget.host}${remoteTarget.port ? `:${remoteTarget.port}` : ""}`;
  }
  return remoteTarget.kind === "wsl" ? ["WSL", remoteTarget.distro].filter(Boolean).join(" · ") : remoteTarget.kind;
}

export function RemoteSettingsSyncDialog({
  open,
  onOpenChange,
  localSettingService,
  remoteSettingService,
  remoteTarget,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  localSettingService: Pick<RemoteSettingsSyncPort, "get">;
  remoteSettingService: RemoteSettingsSyncPort;
  remoteTarget?: RemoteTarget | null;
}) {
  const { intl } = useOrvletIntl();
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [selected, setSelected] = useState<Set<RemoteSettingsSyncGroup>>(
    () => new Set(REMOTE_SETTINGS_SYNC_GROUPS),
  );
  const host = formatRemoteSettingsTarget(remoteTarget);

  // Both hosts are read again every time the dialog opens, so it never shows stale values.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    setPhase({ kind: "loading" });
    setSelected(new Set(REMOTE_SETTINGS_SYNC_GROUPS));
    void (async () => {
      try {
        const [local, remote] = await Promise.all([localSettingService.get(), remoteSettingService.get()]);
        if (!cancelled) setPhase({ kind: "ready", changes: buildRemoteSettingsPatch(local, remote).changes });
      } catch (error) {
        if (!cancelled) setPhase({ kind: "error", message: error instanceof Error ? error.message : String(error) });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [localSettingService, open, remoteSettingService]);

  const toggle = useCallback((group: RemoteSettingsSyncGroup) => {
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(group)) next.delete(group);
      else next.add(group);
      return next;
    });
  }, []);

  const handleSync = useCallback(async () => {
    if (phase.kind !== "ready") return;
    setPhase({ kind: "syncing", changes: phase.changes });
    try {
      const changes = await syncSettingsToRemoteHost({
        local: localSettingService,
        remote: remoteSettingService,
        groups: REMOTE_SETTINGS_SYNC_GROUPS.filter((group) => selected.has(group)),
      });
      // Keys only: values can be URLs or instructions the user typed.
      logger.info("[remote-settings-sync] synced", { count: changes.length, keys: changes.map((change) => change.key) });
      setPhase({ kind: "done", count: changes.length });
    } catch (error) {
      setPhase({ kind: "error", message: error instanceof Error ? error.message : String(error) });
    }
  }, [localSettingService, phase, remoteSettingService, selected]);

  const changes = phase.kind === "ready" || phase.kind === "syncing" ? phase.changes : [];
  const selectedChangeCount = changes.filter((change) => selected.has(change.group)).length;

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl" data-testid="remote-settings-sync-dialog">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "settings.remoteSettingsSync.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "settings.remoteSettingsSync.description" }, { host })}
          </DialogDescription>
        </DialogHeader>
        {phase.kind === "loading" ? (
          <div className="flex items-center gap-2 text-ui-base text-foreground-subtle">
            <Loader2 className="size-4 animate-spin" aria-hidden="true" />
            {intl.formatMessage({ id: "settings.remoteSettingsSync.loading" })}
          </div>
        ) : null}
        {phase.kind === "error" ? (
          <p role="alert" className="text-ui-base text-destructive">
            {intl.formatMessage({ id: "settings.remoteSettingsSync.failed" }, { error: phase.message })}
          </p>
        ) : null}
        {phase.kind === "done" ? (
          <p role="status" className="text-ui-base text-foreground">
            {intl.formatMessage({ id: "settings.remoteSettingsSync.done" }, { count: phase.count, host })}
          </p>
        ) : null}
        {phase.kind === "ready" || phase.kind === "syncing" ? (
          <ul className="flex max-h-[60vh] flex-col gap-3 overflow-y-auto" aria-label={intl.formatMessage({ id: "settings.remoteSettingsSync.groups" })}>
            {REMOTE_SETTINGS_SYNC_GROUPS.map((group) => {
              const groupChanges = changes.filter((change) => change.group === group);
              const label = intl.formatMessage({ id: `settings.remoteSettingsSync.group.${group}` });
              return (
                <li key={group} className="flex flex-col gap-1" data-remote-settings-group={group}>
                  <label className="flex items-center gap-2 text-ui-base font-medium text-foreground">
                    <Checkbox
                      checked={selected.has(group)}
                      onCheckedChange={() => toggle(group)}
                      disabled={phase.kind === "syncing"}
                      aria-label={label}
                    />
                    {label}
                  </label>
                  {groupChanges.length === 0 ? (
                    <p className="pl-6 text-ui-sm text-foreground-subtle">
                      {intl.formatMessage({ id: "settings.remoteSettingsSync.same" })}
                    </p>
                  ) : (
                    <ul className="pl-6 text-ui-sm text-foreground-subtle">
                      {groupChanges.map((change) => (
                        <li key={change.key} data-remote-settings-change={change.key}>
                          <span className="font-mono">{change.key}</span>: {formatValue(change.remote)} → {formatValue(change.local)}
                        </li>
                      ))}
                    </ul>
                  )}
                </li>
              );
            })}
          </ul>
        ) : null}
        <DialogFooter>
          <Button type="button" variant="ghost" onClick={() => onOpenChange(false)}>
            {intl.formatMessage({ id: phase.kind === "done" ? "common.close" : "common.cancel" })}
          </Button>
          {phase.kind === "ready" || phase.kind === "syncing" ? (
            <Button
              type="button"
              onClick={() => void handleSync()}
              disabled={phase.kind === "syncing" || selectedChangeCount === 0}
            >
              {phase.kind === "syncing" ? (
                <Loader2 className="size-4 animate-spin" aria-hidden="true" />
              ) : (
                <UploadCloud className="size-4" aria-hidden="true" />
              )}
              {intl.formatMessage({ id: "settings.remoteSettingsSync.sync" }, { count: selectedChangeCount })}
            </Button>
          ) : null}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
