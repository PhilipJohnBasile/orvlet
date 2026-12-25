// Settings → Data & storage → Encryption → Encrypt artifacts and review comments
// (specs/encrypted-storage.md, "Artifact and review encryption"): choose what is encrypted, turn it
// on or off, rotate the key and follow or resume the conversion. The Local Host owns the key.
import { useState } from "react";
import { KeyRoundIcon, LockIcon } from "lucide-react";
import type { ArtifactEncryptionStatus } from "@orvlet/services";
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
import {
  ARTIFACT_ENCRYPTION_DISABLE_DESCRIPTION,
  ARTIFACT_ENCRYPTION_ENABLE_DESCRIPTION,
  ARTIFACT_ENCRYPTION_KEY_LOSS_WARNING,
  ARTIFACT_ENCRYPTION_READABLE_NOTE,
  ARTIFACT_ENCRYPTION_ROTATE_DESCRIPTION,
} from "@/settings/encryptedStorageCopy.js";
import { SettingsRow } from "@/settings/SettingsPageParts.js";
import { describeArtifactEncryption, useArtifactEncryption } from "@/settings/useArtifactEncryption.js";

type Scopes = ArtifactEncryptionStatus["scopes"];

export function ArtifactEncryptionSettings() {
  const { service, status, error, run } = useArtifactEncryption();
  const [selectOpen, setSelectOpen] = useState(false);
  const [rotateOpen, setRotateOpen] = useState(false);
  const [disableOpen, setDisableOpen] = useState(false);
  const [scopes, setScopes] = useState<Scopes>({ artifacts: true, reviewComments: true });
  const [understood, setUnderstood] = useState(false);
  if (!service) return null;
  const conversion = status?.conversion ?? null;
  const busy = conversion?.running === true;
  const encrypted = status?.mode === "encrypted";
  const percent = conversion && conversion.total > 0 ? Math.round((conversion.done / conversion.total) * 100) : 0;
  const openSelection = () => {
    setScopes(encrypted && status ? { ...status.scopes } : { artifacts: true, reviewComments: true });
    setUnderstood(encrypted);
    setSelectOpen(true);
  };

  return (
    <>
      <SettingsRow
        label="Encrypt artifacts and review comments"
        description={<span data-testid="settings-artifact-encryption-status">{describeArtifactEncryption(status)}</span>}
        control={
          busy ? null : conversion ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid="settings-artifact-encryption-resume"
              onClick={() => void run(() => service.resumeArtifactConversion())}
            >
              Resume
            </Button>
          ) : encrypted ? (
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid="settings-artifact-encryption-disable"
              disabled={!status?.keyAvailable}
              onClick={() => setDisableOpen(true)}
            >
              Turn off…
            </Button>
          ) : (
            <Button
              type="button"
              size="lg"
              variant="outline"
              data-testid="settings-artifact-encryption-enable"
              disabled={!status}
              onClick={openSelection}
            >
              <LockIcon className="size-4" />
              Turn on…
            </Button>
          )
        }
        detail={
          <>
            {encrypted && !busy && !conversion && status?.keyAvailable ? (
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="settings-artifact-encryption-change"
                  onClick={openSelection}
                >
                  Change selection…
                </Button>
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="settings-artifact-encryption-rotate"
                  onClick={() => setRotateOpen(true)}
                >
                  <KeyRoundIcon className="size-4" />
                  Rotate key…
                </Button>
              </div>
            ) : null}
            {busy ? <Progress className="mt-2" value={percent} aria-label="Artifact encryption progress" /> : null}
            {error ? (
              <p className="mt-2 text-ui-caption text-destructive" role="alert">
                {error}
              </p>
            ) : null}
          </>
        }
      />
      <p className="border-t border-border px-4 py-3 text-ui-base leading-6 text-foreground-subtle">
        {ARTIFACT_ENCRYPTION_READABLE_NOTE}
      </p>

      <Dialog open={selectOpen} onOpenChange={setSelectOpen}>
        <DialogContent
          className="w-[min(480px,calc(100vw-2rem))] max-w-none"
          data-testid="settings-artifact-encryption-dialog"
        >
          <DialogTitle className="text-ui-lg font-medium text-foreground">
            {encrypted ? "Change what is encrypted?" : "Encrypt artifacts and review comments?"}
          </DialogTitle>
          <DialogDescription asChild>
            <div className="space-y-2 text-ui-base text-foreground-subtle">
              <p>{ARTIFACT_ENCRYPTION_ENABLE_DESCRIPTION}</p>
              {encrypted ? (
                <p>Files you deselect are decrypted; files you select are encrypted with the current key.</p>
              ) : (
                <p className="font-medium text-foreground">{ARTIFACT_ENCRYPTION_KEY_LOSS_WARNING}</p>
              )}
            </div>
          </DialogDescription>
          <label className="flex items-start gap-2 text-ui-base">
            <Checkbox
              data-testid="settings-artifact-encryption-scope-artifacts"
              checked={scopes.artifacts}
              onCheckedChange={(checked) => setScopes((current) => ({ ...current, artifacts: checked === true }))}
              className="mt-0.5"
            />
            <span>Artifact versions (files, history, titles, thumbnails and live data)</span>
          </label>
          <label className="flex items-start gap-2 text-ui-base">
            <Checkbox
              data-testid="settings-artifact-encryption-scope-review"
              checked={scopes.reviewComments}
              onCheckedChange={(checked) => setScopes((current) => ({ ...current, reviewComments: checked === true }))}
              className="mt-0.5"
            />
            <span>Review comments (comment text and quoted lines)</span>
          </label>
          {encrypted ? null : (
            <label className="flex items-start gap-2 text-ui-base">
              <Checkbox
                data-testid="settings-artifact-encryption-understand"
                checked={understood}
                onCheckedChange={(checked) => setUnderstood(checked === true)}
                className="mt-0.5"
              />
              <span>I understand that if the key is lost these files cannot be read</span>
            </label>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setSelectOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="settings-artifact-encryption-confirm"
              disabled={!understood || (!scopes.artifacts && !scopes.reviewComments)}
              onClick={() => {
                setSelectOpen(false);
                void run(() => service.enableArtifactEncryption({ scopes }));
              }}
            >
              {encrypted ? "Apply" : "Encrypt"}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={rotateOpen} onOpenChange={setRotateOpen}>
        <DialogContent className="w-[min(440px,calc(100vw-2rem))] max-w-none">
          <DialogTitle className="text-ui-lg font-medium text-foreground">Rotate the artifact key?</DialogTitle>
          <DialogDescription className="text-ui-base text-foreground-subtle">
            {ARTIFACT_ENCRYPTION_ROTATE_DESCRIPTION}
          </DialogDescription>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setRotateOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="settings-artifact-encryption-rotate-confirm"
              onClick={() => {
                setRotateOpen(false);
                void run(() => service.rotateArtifactKey());
              }}
            >
              Rotate key
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={disableOpen} onOpenChange={setDisableOpen}>
        <DialogContent className="w-[min(440px,calc(100vw-2rem))] max-w-none">
          <DialogTitle className="text-ui-lg font-medium text-foreground">
            Decrypt artifacts and review comments?
          </DialogTitle>
          <DialogDescription className="text-ui-base text-foreground-subtle">
            {ARTIFACT_ENCRYPTION_DISABLE_DESCRIPTION}
          </DialogDescription>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setDisableOpen(false)}>
              Cancel
            </Button>
            <Button
              type="button"
              data-testid="settings-artifact-encryption-disable-confirm"
              onClick={() => {
                setDisableOpen(false);
                void run(() => service.disableArtifactEncryption());
              }}
            >
              Decrypt
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
