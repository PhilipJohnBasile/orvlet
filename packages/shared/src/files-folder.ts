// The visible Files folder where agent-generated files land (specs/files-folder.md, row 2517).
// Shared shapes only: the host resolves, creates and lists the folder with the node service.

export const DEFAULT_FILES_FOLDER_NAME = "Orvlet Files";

export interface FilesFolderListingEntry {
  /** Absolute path on the host. */
  path: string;
  /** Path relative to the folder root, with `/` separators. */
  relativePath: string;
  size: number;
  modifiedMs: number;
}

export interface FilesFolderListing {
  /** The resolved absolute folder (the setting after `~` expansion, or the default). */
  folder: string;
  /** Regular files in place, newest first. */
  files: FilesFolderListingEntry[];
}
