// Settings → Data & storage → Encryption (specs/encrypted-storage.md): turn encrypted local storage
// on or off, follow the conversion and resume it. The Local Host owns the key and the conversion;
// this view only reads the status and asks for changes.
import { useCallback, useEffect, useState } from "react";
import { LockIcon } from "lucide-react";
import type { EncryptedStorageStatus } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Progress } from "@/components/ui/progress.js";
import { useOptionalServices } from "@/hooks/useServices.js";
import { ArtifactEncryptionSettings } from "@/settings/ArtifactEncryptionSettings.js";
import {
  ENCRYPTED_STORAGE_ENABLE_READABLE_NOTE,
  ENCRYPTED_STORAGE_READABLE_NOTE,
} from "@/settings/encryptedStorageCopy.js";
import { SettingsSubsection } from "@/settings/SettingsFormRows.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";

export function useEncryptedStorage() {
  const service = useOptionalServices()?.encryptedStorageService ?? null;
  const [status, setStatus] = useState<EncryptedStorageStatus | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!service) return undefined;
    let disposed = false;
    service
      .getStatus()
      .then((next) => {
        if (!disposed) setStatus(next);
      })
      .catch((cause: unknown) => {
        if (!disposed) setError(errorText(cause));
      });
    const subscription = service.onDidChangeStatus((next) => setStatus(next));
    return () => {
      disposed = true;
      subscription.dispose();
    };
  }, [service]);

  const run = useCallback(
    async (action: () => Promise<EncryptedStorageStatus>) => {
      setError(null);
      try {
        setStatus(await action());
      } catch (cause) {
        setError(errorText(cause));
      }
    },
    [],
  );
  return { service, status, error, run };
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/^Error:\s*/u, "");
}

/** The status line of the settings row. */
export function describeEncryptedStorage(status: EncryptedStorageStatus | null): string {
  if (!status) return "Checking…";
  const conversion = status.conversion;
  if (conversion) {
    const verb = conversion.direction === "encrypt" ? "Encrypting" : "Decrypting";
    if (conversion.running) {
      return conversion.total > 0 ? `${verb}… ${conversion.done} of ${conversion.total}` : `${verb}…`;
    }
    return conversion.lastError ? `${verb} stopped: ${conversion.lastError}` : `${verb} paused.`;
  }
  if (status.mode === "plaintext") return "Off. Tasks are stored as plain files, protected by FileVault if it is on.";
  if (!status.keyAvailable) return "Key unavailable. Encrypted tasks can't be read until the key is back in your Keychain.";
  return status.encryptTitles
    ? "On. Transcripts, attachments and task titles are encrypted."
    : "On. Transcripts and attachments are encrypted; task titles are not.";
}

export function EncryptedStorageSettings() {
  const { service, status, error, run } = useEncryptedStorage();
  const [enableOpen, setEnableOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [encryptTitles, setEncryptTitles] = useState(true);
  const [understood, setUnderstood] = useState(false);
  if (!service) return null;
  const conversion = status?.conversion ?? null;
  const busy = conversion?.running === true;
  const percent =
    conversion && conversion.total > 0 ? Math.round((conversion.done / conversion.total) * 100) : 0;

  return (
    <SettingsSubsection title="Encryption">
      <SettingsRow
        label="Encrypt tasks on this Mac"
        description={
          <span data-testid="settings-encrypted-storage-status">{describeEncryptedStorage(status)}</span>
        }
        control={
          busy ? null : conversion ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid="settings-encrypted-storage-resume"
              onClick={() => void run(() => service.resume())}
            >
              Resume
            </Button>
          ) : status?.mode === "encrypted" ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid="settings-encrypted-storage-disable"
              disabled={!status.keyAvailable}
              onClick={() => setDisableOpen(true)}
            >
              Turn off…
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid="settings-encrypted-storage-enable"
              disabled={!status}
              onClick={() => {
                setUnderstood(false);
                setEnableOpen(true);
              }}
            >
              <LockIcon className="size-4" />
              Turn on…
            </Button>
          )
        }
        detail={
          <>
            {busy ? <Progress className="mt-2" value={percent} aria-label="Conversion progress" /> : null}
            {error ? (
              <p className="mt-2 text-ui-caption text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </>
        }
      />
      <p className="border-t border-border px-4 py-3 text-ui-base leading-6 text-foreground-subtle">
        {ENCRYPTED_STORAGE_READABLE_NOTE}
      </p>
      {/* Separate key and conversion (specs/encrypted-storage.md, "Artifact and review encryption"). */}
      <ArtifactEncryptionSettings />

      <Dialog open={enableOpen} onOpenChange={setEnableOpen}>
        <DialogContent className="w-[min(480px,calc(100vw-2rem))] max-w-none" data-testid="settings-encrypted-storage-enable-dialog">
          <DialogTitle className="text-ui-lg font-medium text-foreground">Encrypt your tasks?</DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-2 text-ui-base text-foreground-subtle">
              <p>
                Orvlet encrypts task transcripts, prompts, queued messages, to-do lists and
                attachments on this Mac, now and from now on. The key is stored in your macOS
                Keychain.
              </p>
              <p className="font-medium text-foreground">
                If the key is lost, your tasks can't be read by anyone, including you. This happens
                if the Keychain item is deleted or reset, or if the data folder is moved to another
                Mac or user account without it. There is no recovery key.
              </p>
              <p>{ENCRYPTED_STORAGE_ENABLE_READABLE_NOTE}</p>
            </div>
          </DialogDescription>
          <label className="flex items-start gap-2 text-ui-base">
            <Checkbox
              data-testid="settings-encrypted-storage-titles"
              checked={encryptTitles}
              onCheckedChange={(checked) => setEncryptTitles(checked === true)}
              className="mt-0.5"
            />
            <span>Also encrypt task titles (the sidebar still shows them while Orvlet runs)</span>
          </label>
          <label className="flex items-start gap-2 text-ui-base">
            <Checkbox
              data-testid="settings-encrypted-storage-understand"
              checked={understood}
              onCheckedChange={(checked) => setUnderstood(checked === true)}
              className="mt-0.5"
            />
            <span>I understand that if the key is lost my tasks cannot be read</span>
          </label>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setEnableOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="settings-encrypted-storage-confirm"
              disabled={!understood}
              onClick={() => {
                setEnableOpen(false);
                void run(() => service.enable({ encryptTitles }));
              }}
            >
              Encrypt
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disableOpen} onOpenChange={setDisableOpen}>
        <DialogContent className="w-[min(440px,calc(100vw-2rem))] max-w-none">
          <DialogTitle className="text-ui-lg font-medium text-foreground">Decrypt your tasks?</DialogTitle>
          <DialogDescription className="text-ui-base text-foreground-subtle">
            Orvlet decrypts everything it encrypted and then deletes the key from your Keychain. Your
            tasks are then stored as plain files, protected by FileVault if it is on.
          </DialogDescription>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDisableOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="settings-encrypted-storage-disable-confirm"
              onClick={() => {
                setDisableOpen(false);
                void run(() => service.disable());
              }}
            >
              Decrypt
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </SettingsSubsection>
  );
}
