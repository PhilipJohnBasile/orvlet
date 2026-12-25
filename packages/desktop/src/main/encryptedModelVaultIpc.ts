import { ipcMain } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { z } from "zod";
import type { EncryptedModelVaultManager } from "./encryptedModelVaults.js";

const createRequestSchema = z.object({
  parentDirectory: z.string().min(1).max(4096),
}).strict();
const idRequestSchema = z.object({
  id: z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u),
}).strict();

/** Renderer commands contain paths and vault IDs only; passphrases never leave the vault helper. */
export function registerEncryptedModelVaultIpcHandlers(options: {
  readonly vaults: EncryptedModelVaultManager;
  readonly available: () => Promise<boolean>;
  /** Stops the Orvlet Engine so no vault file stays open; it starts again on the next model request. */
  readonly stopEngine: () => Promise<unknown>;
}): void {
  // Only the English message crosses IPC, not the error class name.
  const plain = async <T>(operation: () => Promise<T>): Promise<T> => {
    try {
      return await operation();
    } catch (error) {
      throw new Error(error instanceof Error ? error.message : "The encrypted model vault operation could not be completed.");
    }
  };
  const requireAvailable = async () => {
    if (!(await options.available())) {
      throw new Error("Encrypted model vaults need this Mac's Secure Enclave, a login password and the vault helper.");
    }
  };

  ipcMain.handle(PlatformChannels.GetEncryptedModelVaults, async () => ({
    available: await options.available(),
    vaults: await options.vaults.list(),
  }));

  ipcMain.handle(PlatformChannels.CreateEncryptedModelVault, async (_event, request: unknown) => {
    const parsed = createRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Choose a valid folder for the encrypted model vault.");
    await requireAvailable();
    return plain(() => options.vaults.create(parsed.data.parentDirectory));
  });

  ipcMain.handle(PlatformChannels.UnlockEncryptedModelVault, async (_event, request: unknown) => {
    const parsed = idRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Select a valid encrypted model vault.");
    await requireAvailable();
    return plain(() => options.vaults.unlock(parsed.data.id));
  });

  ipcMain.handle(PlatformChannels.LockEncryptedModelVault, async (_event, request: unknown) => {
    const parsed = idRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Select a valid encrypted model vault.");
    return plain(() => options.vaults.lock(parsed.data.id, options.stopEngine));
  });
  ipcMain.handle(PlatformChannels.RotateEncryptedModelVault, async (_event, request: unknown) => {
    const parsed = idRequestSchema.safeParse(request);
    if (!parsed.success) throw new Error("Select a valid encrypted model vault.");
    await requireAvailable();
    return plain(() => options.vaults.rotate(parsed.data.id));
  });
}
