// The Local Host's Picker flow (specs/google-workspace-in-place-edit.md, "Google Picker"): one pick at
// a time, the picked files recorded in the settings file, and the loopback test seam.
import { googleFileKindFromMimeType, type GoogleWorkspaceFilePickStart, type GoogleWorkspacePickedFile } from "@orvlet/shared";
import { GooglePickerError, startGooglePickerPage, type GooglePickerPage } from "./googleWorkspacePicker.js";

export const MAX_PICKED_FILES = 20;

/** The picked files of a settings file, dropping anything malformed. */
export function readPickedFiles(value: unknown): GoogleWorkspacePickedFile[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter(
      (entry): entry is GoogleWorkspacePickedFile =>
        Boolean(entry) &&
        typeof entry.fileId === "string" &&
        /^[A-Za-z0-9_-]{10,200}$/u.test(entry.fileId) &&
        ["document", "spreadsheet", "presentation"].includes(entry.kind) &&
        typeof entry.name === "string" &&
        typeof entry.pickedAt === "number",
    )
    .slice(0, MAX_PICKED_FILES)
    .map((entry) => ({ fileId: entry.fileId, kind: entry.kind, name: entry.name.slice(0, 500), pickedAt: entry.pickedAt }));
}

/** Newest first, one entry per file. */
export function mergePickedFiles(added: GoogleWorkspacePickedFile[], current: GoogleWorkspacePickedFile[] = []): GoogleWorkspacePickedFile[] {
  return [...added, ...current.filter((entry) => !added.some((item) => item.fileId === entry.fileId))].slice(0, MAX_PICKED_FILES);
}

export interface GooglePickerFlowDependencies {
  /** The saved project number, or undefined. */
  appId(): Promise<string | undefined>;
  developerKey(): Promise<string | null>;
  /** The saved sign-in's current access token (refuses while offline). */
  accessToken(): Promise<string>;
  record(added: GoogleWorkspacePickedFile[]): Promise<void>;
  setLastError(message: string | undefined): void;
  scriptUrl: string;
  /** Set with the loopback test base URL: the stub answers like the Picker, no browser opens. */
  testOrigin?: string;
  fetch: typeof fetch;
  now: () => number;
}

export function createGooglePickerFlow(deps: GooglePickerFlowDependencies) {
  let pending: { page: GooglePickerPage; done: Promise<void> } | undefined;

  async function cancel(): Promise<void> {
    pending?.page.close();
    await pending?.done;
  }

  return {
    isPending: () => pending !== undefined,
    cancel,
    async begin(): Promise<GoogleWorkspaceFilePickStart> {
      const appId = await deps.appId();
      const developerKey = appId ? await deps.developerKey() : null;
      if (!appId || !developerKey) {
        throw new Error("Save your Google Cloud project number and browser API key under Settings > Connectors > Google Docs and Slides first.");
      }
      const token = await deps.accessToken();
      await cancel();
      const page = await startGooglePickerPage({ accessToken: token, developerKey, appId, scriptUrl: deps.scriptUrl });
      const done = page.picked
        .then(async (docs) => {
          const at = deps.now();
          const added = docs.flatMap((doc) => {
            const kind = googleFileKindFromMimeType(doc.mimeType);
            return kind ? [{ fileId: doc.id, kind, name: doc.name, pickedAt: at }] : [];
          });
          await deps.record(added);
          deps.setLastError(undefined);
        })
        .catch((error: unknown) => {
          if (!(error instanceof GooglePickerError && error.code === "cancelled")) deps.setLastError(error instanceof Error ? error.message : "The file picker failed.");
        })
        .finally(() => {
          if (pending?.page === page) pending = undefined;
        });
      pending = { page, done };
      if (deps.testOrigin) {
        void deps
          .fetch(`${deps.testOrigin}/picker/open?page=${encodeURIComponent(page.pageUrl)}`, { signal: AbortSignal.timeout(30_000) })
          .catch(() => page.close());
        return { pickUrl: page.pageUrl, followed: true };
      }
      return { pickUrl: page.pageUrl, followed: false };
    },
  };
}
