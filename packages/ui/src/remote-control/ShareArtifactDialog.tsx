// Share artifact (specs/remote-control-shared-artifacts-row1364.md): the owner chooses which paired
// devices may read the version shown in the artifact pane, and whether they may suggest changes.
// Main stores the share with the paired devices; nothing is published anywhere else.
import { useEffect, useMemo, useState } from "react";
import {
  isRemoteWorkspaceIdentity,
  REMOTE_ARTIFACT_SUGGEST_KINDS,
  remoteArtifactKindOf,
  sameRemoteArtifact,
  type RemoteArtifactAccess,
  type RemoteControlState,
} from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

export interface ShareArtifactSubject {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  artifactId: string;
  title: string;
  kind: string;
  versionHash: string;
  versionCreatedAt?: number;
}

function basename(path: string): string {
  return path.replace(/[\\/]+$/u, "").split(/[\\/]/u).at(-1) || path;
}

/** The share's scope: the workspace key and the remote flag, as the window reports its projects. */
export function shareScopeOf(subject: ShareArtifactSubject) {
  const identity = subject.workspaceIdentity?.trim();
  return {
    workspace: identity || subject.workspacePath,
    remote: Boolean(subject.remoteSessionId) || Boolean(identity && isRemoteWorkspaceIdentity(identity)),
    taskId: subject.taskId,
    artifactId: subject.artifactId,
  };
}

/** The Remote control state, read when the dialog opens and kept current while it is open. */
function useRemoteControlState(open: boolean): RemoteControlState | null {
  const platform = useOptionalPlatform();
  const [state, setState] = useState<RemoteControlState | null>(null);
  useEffect(() => {
    if (!open || !platform?.getRemoteControlState) return;
    let disposed = false;
    void platform
      .getRemoteControlState()
      .then((next) => {
        if (!disposed) setState(next);
      })
      .catch((error: unknown) => logger.warn("[remote-control] state read failed", error));
    const dispose = platform.onRemoteControlStateChanged?.((next) => setState(next));
    return () => {
      disposed = true;
      dispose?.();
    };
  }, [open, platform]);
  return state;
}

export function ShareArtifactDialog({ open, onOpenChange, subject }: { open: boolean; onOpenChange: (open: boolean) => void; subject: ShareArtifactSubject }) {
  const platform = useOptionalPlatform();
  const state = useRemoteControlState(open);
  const scope = useMemo(() => shareScopeOf(subject), [subject]);
  const existing = state?.artifactShares?.find((share) => sameRemoteArtifact(share, scope)) ?? null;
  const kind = remoteArtifactKindOf(subject.kind);
  const canSuggest = kind !== null && REMOTE_ARTIFACT_SUGGEST_KINDS.includes(kind);
  const [deviceIds, setDeviceIds] = useState<string[]>([]);
  const [access, setAccess] = useState<RemoteArtifactAccess>("view");
  const [busy, setBusy] = useState(false);
  const existingKey = existing ? `${existing.id}:${existing.updatedAt}` : "";

  useEffect(() => {
    if (!open) return;
    setDeviceIds(existing ? existing.deviceIds : []);
    setAccess(existing?.access ?? "view");
    // Reset only when the dialog opens or the stored share changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, existingKey]);

  const devices = state?.devices ?? [];
  const run = async (work: () => Promise<RemoteControlState | undefined> | undefined, failure: string) => {
    setBusy(true);
    try {
      await work();
      onOpenChange(false);
    } catch (error) {
      logger.warn("[remote-control] share change failed", error);
      toast(failure);
    } finally {
      setBusy(false);
    }
  };
  const share = () =>
    run(
      () =>
        platform?.setRemoteControlArtifactShare?.({
          ...scope,
          versionHash: subject.versionHash,
          title: subject.title.slice(0, 200) || "Artifact",
          projectName: basename(subject.workspacePath).slice(0, 200) || "Project",
          kind: kind!,
          access: canSuggest ? access : "view",
          deviceIds,
        }),
      "Could not share the artifact.",
    );

  const unavailable =
    !platform?.setRemoteControlArtifactShare ? "Sharing with paired devices is available in the desktop app." :
    kind === null ? "Images and other files cannot be shared with paired devices." :
    devices.length === 0 ? "Turn on remote control and pair a device first." : null;

  return (
    <Dialog open={open} onOpenChange={(next) => (!busy ? onOpenChange(next) : undefined)}>
      <DialogContent className="max-w-lg" data-testid="share-artifact-dialog">
        <DialogHeader>
          <DialogTitle>Share artifact</DialogTitle>
          <DialogDescription>
            Paired devices you choose can read this version of “{subject.title}” over remote control. Its other files, the task and the
            conversation are not shared.
          </DialogDescription>
        </DialogHeader>
        <p className="text-ui-sm text-foreground-subtle" data-testid="share-artifact-version">
          Version {subject.versionHash.slice(0, 8)}
          {subject.versionCreatedAt ? ` · ${new Date(subject.versionCreatedAt).toLocaleString()}` : ""}
          {existing && existing.versionHash !== subject.versionHash ? ` · shared now: ${existing.versionHash.slice(0, 8)}` : ""}
        </p>
        {unavailable ? (
          <p className="text-ui-sm text-foreground-subtle" role="status" data-testid="share-artifact-unavailable">{unavailable}</p>
        ) : (
          <div className="flex flex-col gap-3">
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-ui-sm font-medium">Devices</legend>
              {devices.map((device) => (
                <label key={device.id} className="inline-flex items-center gap-2 text-ui-sm">
                  <Checkbox
                    data-testid={`share-artifact-device-${device.name}`}
                    checked={deviceIds.includes(device.id)}
                    disabled={busy}
                    onCheckedChange={(checked) =>
                      setDeviceIds((current) => (checked === true ? [...new Set([...current, device.id])] : current.filter((id) => id !== device.id)))
                    }
                  />
                  {device.name}
                </label>
              ))}
            </fieldset>
            <fieldset className="flex flex-col gap-2">
              <legend className="mb-1 text-ui-sm font-medium">Access</legend>
              <label className="inline-flex items-center gap-2 text-ui-sm">
                <input type="radio" name="share-artifact-access" data-testid="share-artifact-access-view" checked={access === "view"} disabled={busy} onChange={() => setAccess("view")} />
                View
              </label>
              <label className="inline-flex items-center gap-2 text-ui-sm">
                <input
                  type="radio"
                  name="share-artifact-access"
                  data-testid="share-artifact-access-suggest"
                  checked={access === "suggest"}
                  disabled={busy || !canSuggest}
                  onChange={() => setAccess("suggest")}
                />
                View and suggest changes{canSuggest ? " (you review each suggestion on this Mac)" : " (Markdown and Mermaid only)"}
              </label>
            </fieldset>
          </div>
        )}
        <DialogFooter>
          {existing ? (
            <Button
              type="button"
              variant="ghost"
              disabled={busy}
              data-testid="share-artifact-stop"
              onClick={() => void run(() => platform?.revokeRemoteControlArtifactShare?.(existing.id), "Could not stop sharing.")}
            >
              Stop sharing
            </Button>
          ) : null}
          <Button type="button" variant="outline" disabled={busy} onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button type="button" disabled={busy || unavailable !== null || deviceIds.length === 0} data-testid="share-artifact-save" onClick={() => void share()}>
            {existing ? "Update" : "Share"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
