import { useCallback, useEffect, useState } from "react";
import type { IPlatformService } from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { logger } from "@/logger.js";
import { Button } from "@/components/ui/button.js";
import { SettingsGroupCard } from "@/settings/SettingsPageParts.js";
import { describe } from "@/settings/local-models/localModelsShared.js";

interface ModelVaultView {
  readonly id: string;
  readonly imagePath: string;
  readonly state: "locked" | "mounted" | "unavailable";
  readonly mountPath?: string;
  readonly detail?: string;
}

export function EncryptedModelVaultsCard({
  vaults,
  available,
  onChooseDirectory,
  onCreate,
  onUnlock,
  onLock,
  onRotate,
  onRefresh,
  onLibraryChanged,
  onReveal,
}: {
  vaults: readonly ModelVaultView[];
  available: boolean;
  onChooseDirectory: () => Promise<string | undefined | null>;
  onCreate: (parentDirectory: string) => Promise<ModelVaultView>;
  onUnlock: (id: string) => Promise<ModelVaultView>;
  onLock: (id: string) => Promise<ModelVaultView>;
  onRotate?: (id: string) => Promise<ModelVaultView>;
  onRefresh: () => Promise<void>;
  onLibraryChanged: () => Promise<unknown>;
  onReveal: (path: string) => Promise<void>;
}) {
  const confirm = useConfirmDialog();
  const [working, setWorking] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const run = async (key: string, operation: () => Promise<unknown>, refreshLibrary = false) => {
    setWorking(key);
    setError(null);
    setNotice(null);
    try {
      const result = await operation();
      await onRefresh();
      if (refreshLibrary && result !== false && (await onLibraryChanged()) === false) {
        throw new Error("The Engine could not scan the encrypted model vault. Refresh to retry.");
      }
    } catch (failure) {
      setError(describe(failure));
    } finally {
      setWorking(null);
    }
  };
  const create = () =>
    void run("create", async () => {
      const parentDirectory = await onChooseDirectory();
      if (!parentDirectory) return false;
      await onCreate(parentDirectory);
      return true;
    }, true);
  const rotate = (vault: ModelVaultView) => {
    if (!onRotate) return;
    void run(`${vault.id}:rotate`, async () => {
      const accepted = await confirm({
        title: "Rotate this vault’s key?",
        description: `Replace the key and disk passphrase for ${vault.imagePath}. macOS will ask you to authenticate. The image contents stay in place and the vault stays locked.`,
        confirmLabel: "Rotate key",
      });
      if (!accepted) return;
      await onRotate(vault.id);
      setNotice("Vault key rotated. The vault is locked.");
    });
  };

  return (
    <SettingsGroupCard>
      <div className="min-w-0 space-y-3 py-4" data-testid="encrypted-model-vaults">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 flex-1">
            <h3 className="text-ui-lg font-medium text-foreground">Encrypted model vaults</h3>
            <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
              Store private model weights in an AES-256 encrypted APFS disk image. Vaults stay locked
              after restart and ask macOS for Touch ID or your account password when you unlock one.
              Quitting Orvlet or choosing Lock stops the Engine and ejects the vault. While the Engine
              has a model loaded, its weights are unencrypted in memory.
            </p>
          </div>
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={!available || working !== null}
            data-testid="encrypted-model-vault-create"
            onClick={create}
          >
            Create encrypted vault…
          </Button>
        </div>
        {!available ? (
          <p className="max-w-[70ch] text-ui-sm text-foreground-subtle">
            Encrypted model vaults need a Mac with a Secure Enclave, a login password and the vault
            helper included in this installation.
          </p>
        ) : null}
        {error ? (
          <p role="alert" className="text-ui-sm text-destructive">
            {error}
          </p>
        ) : null}
        {notice ? <p role="status" className="text-ui-sm text-foreground-subtle">{notice}</p> : null}
        {vaults.length === 0 ? (
          <p className="text-ui-sm text-foreground-subtle">No encrypted model vaults yet.</p>
        ) : (
          <ul className="space-y-2">
            {vaults.map((vault) => (
              <li
                key={vault.id}
                className="flex flex-wrap items-center justify-between gap-2 rounded border p-3"
                data-testid="encrypted-model-vault-row"
                data-state={vault.state}
              >
                <div className="min-w-0 flex-1">
                  <p className="break-all font-mono text-ui-sm">{vault.imagePath}</p>
                  <p className="text-ui-xs text-foreground-subtle">
                    {vault.state === "mounted"
                      ? "Unlocked · Engine library folder is available."
                      : vault.state === "locked"
                        ? vault.detail ?? "Locked · unlock to add these models to the library."
                        : vault.detail ?? "The encrypted disk image is unavailable."}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {vault.state === "locked" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!available || working !== null}
                      data-testid="encrypted-model-vault-unlock"
                      onClick={() => void run(vault.id, () => onUnlock(vault.id), true)}
                    >
                      {working === vault.id ? "Unlocking…" : "Unlock"}
                    </Button>
                  ) : null}
                  {vault.state === "locked" && onRotate ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={!available || working !== null}
                      onClick={() => rotate(vault)}
                    >
                      {working === `${vault.id}:rotate` ? "Rotating key…" : "Rotate key…"}
                    </Button>
                  ) : null}
                  {vault.state === "mounted" ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      disabled={working !== null}
                      data-testid="encrypted-model-vault-lock"
                      onClick={() => void run(`${vault.id}:lock`, () => onLock(vault.id), true)}
                    >
                      {working === `${vault.id}:lock` ? "Locking…" : "Lock"}
                    </Button>
                  ) : null}
                  {vault.mountPath ? (
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      disabled={working !== null}
                      onClick={() =>
                        void run(`${vault.id}:mount`, () => onReveal(vault.mountPath!), false)
                      }
                    >
                      Open vault folder
                    </Button>
                  ) : null}
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    disabled={working !== null}
                    onClick={() => void run(`${vault.id}:image`, () => onReveal(vault.imagePath), false)}
                  >
                    Show image in Finder
                  </Button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </SettingsGroupCard>
  );
}

type VaultList = Awaited<ReturnType<NonNullable<IPlatformService["getEncryptedModelVaults"]>>>;

/** Desktop on macOS only: the platform offers vault commands; elsewhere nothing is shown. */
export function EncryptedModelVaults({
  onLibraryChanged,
  onReveal,
}: {
  onLibraryChanged: () => Promise<unknown>;
  onReveal: (path: string) => Promise<void>;
}) {
  const platform = usePlatform();
  const [list, setList] = useState<VaultList | null>(null);
  const refresh = useCallback(async () => {
    if (!platform.getEncryptedModelVaults) return;
    try {
      setList(await platform.getEncryptedModelVaults());
    } catch (failure) {
      logger.warn("[ModelLibrary] Reading encrypted model vaults failed", failure);
      setList((previous) => previous ?? { available: false, vaults: [] });
    }
  }, [platform]);
  useEffect(() => {
    void refresh();
  }, [refresh]);
  if (!list || !platform.createEncryptedModelVault || !platform.unlockEncryptedModelVault || !platform.lockEncryptedModelVault) {
    return null;
  }
  const unsupported = () => Promise.reject(new Error("Encrypted model vaults are not available here."));
  return (
    <EncryptedModelVaultsCard
      vaults={list.vaults}
      available={list.available}
      onChooseDirectory={() => platform.selectDirectory()}
      onCreate={(parentDirectory) => platform.createEncryptedModelVault?.(parentDirectory) ?? unsupported()}
      onUnlock={(id) => platform.unlockEncryptedModelVault?.(id) ?? unsupported()}
      onLock={(id) => platform.lockEncryptedModelVault?.(id) ?? unsupported()}
      onRotate={platform.rotateEncryptedModelVault ? (id) => platform.rotateEncryptedModelVault?.(id) ?? unsupported() : undefined}
      onRefresh={refresh}
      onLibraryChanged={onLibraryChanged}
      onReveal={onReveal}
    />
  );
}
