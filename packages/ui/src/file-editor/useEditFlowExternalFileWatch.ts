// Captures changes from another local editor or an agent while the file is open here. The existing
// edit-flow store remains the only owner of accepted edits (specs/editor-edit-flow-external-file-changes-v153.md).
import { useCallback, useEffect, useMemo } from "react";
import type { IDisposable } from "@orvlet/rpc";
import type { IEditorCompletionService, IFileService, IFileWatcherService } from "@orvlet/services";
import { isSecretFilePath, type FileWatchEvent } from "@orvlet/shared";
import { getContainingDirectoryPath } from "@/lib/path.js";
import { isDraftDirty, toEditorText, useFileEditorDraftStore } from "@/lib/fileEditor.js";
import { recordCheckedEdit, useEditFlowStore } from "./editFlowStore.js";

export interface EditFlowExternalTextOptions {
  /** The user explicitly confirmed discarding a dirty draft before reloading from disk. */
  allowDirtyDraft?: boolean;
}

interface EditFlowExternalFileTrackerOptions {
  enabled: boolean;
  workspaceKey: string;
  workspacePath: string;
  workspaceIdentity?: string;
  path: string;
  draftKey: string;
  fileService: Pick<IFileService, "readWorkspaceTextFile">;
  completionService: Pick<IEditorCompletionService, "checkEditFlowPaths"> | null;
  fileWatcherService: Pick<IFileWatcherService, "watch" | "unwatch" | "onDynamicChange"> | null;
}

export interface EditFlowExternalFileTracker {
  /** Records a just-reloaded disk version relative to the draft's previous saved version. */
  recordLoadedText(content: string, options?: EditFlowExternalTextOptions): Promise<boolean>;
  /** Watches one file's parent and rereads only that file. */
  start(): () => void;
}

function normalizeWatchPath(path: string): string {
  const normalized = path.trim().replaceAll("\\", "/").replace(/\/+$/u, "");
  return /^[a-zA-Z]:\//u.test(normalized) || normalized.startsWith("//")
    ? normalized.toLowerCase()
    : normalized;
}

function isFileWatchEventForPath(event: FileWatchEvent, path: string): boolean {
  return !event.changedPath || normalizeWatchPath(event.changedPath) === normalizeWatchPath(path);
}

/** Builds a watcher/recorder for one local file without making a second copy of edit-flow state. */
export function createEditFlowExternalFileTracker(
  options: EditFlowExternalFileTrackerOptions,
): EditFlowExternalFileTracker {
  const parentPath = getContainingDirectoryPath(options.path);
  let active = false;
  let lifecycle = 0;
  let observation = 0;
  let readGeneration = 0;

  const pathIsAccepted = async (): Promise<boolean> => {
    const service = options.completionService;
    if (!service || isSecretFilePath(options.path)) return false;
    const workspaceIdentity = options.workspaceIdentity?.trim();
    try {
      const checked = await service.checkEditFlowPaths({
        workspacePath: options.workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        paths: [options.path],
      });
      return checked.accepted.some((entry) => entry.path === options.path);
    } catch {
      return false;
    }
  };

  const recordLoadedText = async (
    content: string,
    recordOptions: EditFlowExternalTextOptions = {},
  ): Promise<boolean> => {
    const completionService = options.completionService;
    if (!completionService) return false;

    const entry = useFileEditorDraftStore.getState().drafts[options.draftKey];
    if (!entry || (isDraftDirty(entry) && !recordOptions.allowDirtyDraft)) return false;

    const base = entry.baseText;
    const saved = toEditorText(content);
    const workspaceIdentity = options.workspaceIdentity?.trim();
    const tracked = useEditFlowStore
      .getState()
      .workspaces[options.workspaceKey]?.files.find((file) => file.path === options.path);

    // A new observation supersedes pending admission even when it needs no store update.
    // Otherwise a disk reversion, or the final A of an A-B-A burst, can leave stale text queued.
    const expectedObservation = ++observation;
    if ((saved === base && !tracked) || tracked?.latest === saved) return false;

    const expectedLifecycle = lifecycle;
    const expectedDraft = entry;
    const isCurrent = (): boolean => {
      if (!active || lifecycle !== expectedLifecycle || observation !== expectedObservation)
        return false;
      const current = useFileEditorDraftStore.getState().drafts[options.draftKey];
      return Boolean(
        current &&
        current.baseText === expectedDraft.baseText &&
        current.version.sha256 === expectedDraft.version.sha256 &&
        current.text === expectedDraft.text &&
        (recordOptions.allowDirtyDraft || !isDraftDirty(current)),
      );
    };

    return recordCheckedEdit({
        service: completionService,
        workspaceKey: options.workspaceKey,
        workspacePath: options.workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        path: options.path,
        previous: base,
        saved,
        isCurrent,
    });
  };

  const start = (): (() => void) => {
    const expectedLifecycle = ++lifecycle;
    active = true;
    let stopped = false;
    let watcherId: string | null = null;
    let subscription: IDisposable | null = null;

    const stop = (): void => {
      if (stopped) return;
      stopped = true;
      subscription?.dispose();
      subscription = null;
      if (watcherId && options.fileWatcherService) {
        void options.fileWatcherService.unwatch({ id: watcherId }).catch(() => undefined);
        watcherId = null;
      }
      if (lifecycle === expectedLifecycle) {
        active = false;
        lifecycle += 1;
        observation += 1;
        readGeneration += 1;
      }
    };

    if (
      !options.enabled ||
      !parentPath ||
      !options.fileWatcherService ||
      !options.completionService ||
      isSecretFilePath(options.path)
    ) {
      return stop;
    }

    const refresh = async (): Promise<void> => {
      if (stopped || lifecycle !== expectedLifecycle) return;
      const expectedRead = ++readGeneration;
      try {
        if (!(await pathIsAccepted())) return;
        if (stopped || lifecycle !== expectedLifecycle || expectedRead !== readGeneration) return;
        const result = await options.fileService.readWorkspaceTextFile({
          workspaceRoot: options.workspacePath,
          path: options.path,
        });
        if (
          stopped ||
          lifecycle !== expectedLifecycle ||
          expectedRead !== readGeneration ||
          result.status !== "ok"
        ) {
          return;
        }
        await recordLoadedText(result.content);
      } catch {
        // Monitoring only supplements the existing editor. A read failure leaves both stores alone.
      }
    };

    const startWatching = async (): Promise<void> => {
      if (!(await pathIsAccepted()) || stopped || lifecycle !== expectedLifecycle) return;
      const { id } = await options.fileWatcherService!.watch({ path: parentPath });
      if (stopped || lifecycle !== expectedLifecycle) {
        void options.fileWatcherService?.unwatch({ id }).catch(() => undefined);
        return;
      }
      watcherId = id;
      subscription = options.fileWatcherService!.onDynamicChange(id)((event) => {
        if (isFileWatchEventForPath(event, options.path)) void refresh();
      });
      // Subscribe first, then close the gap between the editor's first read and watcher setup.
      void refresh();
    };

    void startWatching().catch(() => {
      if (watcherId) stop();
    });

    return stop;
  };

  return { recordLoadedText, start };
}

/** Local file changes only; the remote workspace Host owns a different path and identity. */
export function useEditFlowExternalFileWatch(
  options: EditFlowExternalFileTrackerOptions,
): EditFlowExternalFileTracker["recordLoadedText"] {
  const tracker = useMemo(
    () => createEditFlowExternalFileTracker(options),
    [
      options.completionService,
      options.draftKey,
      options.enabled,
      options.fileService,
      options.fileWatcherService,
      options.path,
      options.workspaceIdentity,
      options.workspaceKey,
      options.workspacePath,
    ],
  );

  useEffect(() => tracker.start(), [tracker]);
  return useCallback(tracker.recordLoadedText, [tracker]);
}
