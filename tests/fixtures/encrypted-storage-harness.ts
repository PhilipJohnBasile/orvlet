// Shared by tests/encrypted-storage-conversion.test.ts and its child process: an isolated data root
// with a session store, a task index and artifact files, and the credential store with the existing
// OS-encryption test double (tests/os-credential-storage.test.ts). No Keychain is touched.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { join } from "node:path";
import { createCredentialService } from "../../packages/services/src/credential/credentialService.ts";
import { createDesktopCredentialEncryption } from "../../packages/desktop/src/main/desktopCredentialEncryption.ts";
import { createEncryptedStorageService } from "../../packages/services/src/encryptedStorage/encryptedStorageService.ts";

/** The OS API double, keyed by a hex key shared with the child process. */
export function nativeDouble(hexKey: string) {
  const key = Buffer.from(hexKey, "hex");
  return {
    isEncryptionAvailable: () => true,
    // A keyring-backed Linux store (libsecret); ignored on macOS.
    getSelectedStorageBackend: () => "gnome_libsecret",
    encryptString(value: string) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const bytes = Buffer.concat([cipher.update(value), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), bytes]);
    },
    decryptString(value: Buffer) {
      const cipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
      cipher.setAuthTag(value.subarray(12, 28));
      return Buffer.concat([cipher.update(value.subarray(28)), cipher.final()]).toString();
    },
  };
}

export function harnessPaths(root: string) {
  return {
    dataRoot: join(root, ".orvlet"),
    sessionDbPath: join(root, ".orvlet", "cli", "db", "db.sqlite"),
    tasksIndexPath: join(root, ".orvlet", "v2", "tasks-index.sqlite"),
    artifactsRoot: join(root, ".orvlet", "cli", "artifacts"),
    credentialsFile: join(root, ".orvlet", "v2", "credentials.json"),
  };
}

export function createHarnessService(
  root: string,
  osKeyHex: string,
  extra: { afterUnit?: () => void; batchSize?: number; afterArtifactUnit?: () => void | Promise<void> } = {},
) {
  const paths = harnessPaths(root);
  const credentials = createCredentialService({
    filePath: paths.credentialsFile,
    encryption: createDesktopCredentialEncryption({ whenReady: async () => {}, safeStorage: nativeDouble(osKeyHex) }),
  });
  const service = createEncryptedStorageService({
    credentials,
    paths: { dataRoot: paths.dataRoot, tasksIndexPath: paths.tasksIndexPath },
    quietPeriodMs: 5,
    ...extra,
  });
  return { service, credentials, paths };
}
