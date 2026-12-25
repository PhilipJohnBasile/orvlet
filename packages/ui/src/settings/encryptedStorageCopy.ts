// What Settings → Data & storage → Encryption says stays readable (specs/encrypted-storage.md,
// "Stays plaintext" and "Artifact and review encryption"). Kept in one place so the page and the
// dialogs cannot drift from the specification's list.

/** The note under the Encryption row. */
export const ENCRYPTED_STORAGE_READABLE_NOTE =
  "Encrypted with a key kept in your macOS Keychain. Metadata stays readable: dates, project " +
  "folders, models, token usage, workflow journals and project memories. Model rooms are stored " +
  "unencrypted; artifacts and review comments are encrypted only if you turn that on below. " +
  "Exported conversations, task bundles and replays are not encrypted.";

/** The paragraph of the "Encrypt your tasks?" dialog about what is not encrypted. */
export const ENCRYPTED_STORAGE_ENABLE_READABLE_NOTE =
  "Dates, project folders, models, token usage, workflow journals and project memories stay " +
  "readable, and model rooms are not encrypted. Artifacts and review comments have their own " +
  "setting. Cached copies of image and PDF attachments are deleted and recreated when needed.";

/** The note under the artifact and review encryption row. */
export const ARTIFACT_ENCRYPTION_READABLE_NOTE =
  "Uses its own key in your macOS Keychain. File names, sizes and dates stay readable, including " +
  "content hashes that show whether two versions are the same. Source files in your project, " +
  "exported PDFs and published copies are not encrypted. An open artifact is decrypted in memory " +
  "while Orvlet shows it.";

/** What the "Encrypt artifacts and review comments?" dialog says before the choices. */
export const ARTIFACT_ENCRYPTION_ENABLE_DESCRIPTION =
  "Orvlet encrypts the selected files on this Mac, now and from now on, with a separate key stored " +
  "in your macOS Keychain. Artifact versions include their files, history, titles, thumbnails and " +
  "live data. Encrypted versions open in memory only, so Open in browser is unavailable for them.";

/** The key-loss warning of the enable dialog. */
export const ARTIFACT_ENCRYPTION_KEY_LOSS_WARNING =
  "If the key is lost, these files can't be read by anyone, including you. This happens if the " +
  "Keychain item is deleted or reset, or if the data folder is moved to another Mac or user " +
  "account without it. There is no recovery key.";

/** The confirmation of "Rotate key…". */
export const ARTIFACT_ENCRYPTION_ROTATE_DESCRIPTION =
  "Orvlet creates a new key, encrypts every artifact and review file again with it, and then " +
  "removes the old key. Both keys stay in your Keychain until that is finished, so nothing becomes " +
  "unreadable if it is interrupted.";

/** The confirmation of "Turn off…". */
export const ARTIFACT_ENCRYPTION_DISABLE_DESCRIPTION =
  "Orvlet decrypts every artifact and review file it encrypted and then deletes their key from your " +
  "Keychain. The files are then stored as plain files, protected by FileVault if it is on.";
