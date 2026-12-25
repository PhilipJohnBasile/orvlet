// Encrypted model vaults in the desktop Main process (specs/encrypted-model-vaults.md): the helper
// path, the manager, its IPC and how unlocked vaults join the engine's library folders.
import { dirname, join } from "node:path";
import { createEncryptedModelVaults, type EncryptedModelVaultManager } from "./encryptedModelVaults.js";
import { createVaultHelper } from "./encryptedModelVaultNative.js";
import { registerEncryptedModelVaultIpcHandlers } from "./encryptedModelVaultIpc.js";

export { withVaultFolders } from "./encryptedModelVaults.js";
export { encryptedModelVaultHelperPath } from "./encryptedModelVaultNative.js";

export function installEncryptedModelVaults(options: {
  readonly settingsFile: string;
  readonly helperPath: string;
  readonly engine: () => { reconfigure(): Promise<unknown>; stop(): Promise<unknown> } | null;
  readonly logger: { warn(message: string): void };
}): EncryptedModelVaultManager {
  const root = join(dirname(options.settingsFile), "model-vaults");
  const helper = createVaultHelper(options.helperPath);
  const vaults = createEncryptedModelVaults({
    metadataPath: join(root, "vaults.json"),
    mountRoot: join(root, "mounts"),
    helper,
    onFoldersChanged: async () => options.engine()?.reconfigure(),
  });
  let confirmed = false;
  registerEncryptedModelVaultIpcHandlers({
    vaults,
    // Availability shows nothing to the person; a positive answer holds for the run.
    available: async () => {
      if (confirmed) return true;
      if (process.platform !== "darwin") return false;
      try {
        const facts = await helper.availability();
        confirmed = facts.secureEnclave && facts.authentication !== "none";
      } catch {
        options.logger.warn("[model-vault] helper availability could not be read");
      }
      return confirmed;
    },
    stopEngine: async () => options.engine()?.stop(),
  });
  return vaults;
}
