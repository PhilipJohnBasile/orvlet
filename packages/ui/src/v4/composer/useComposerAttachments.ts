/* oxlint-disable eslint(max-lines) -- Attachment scope transitions, staging, and upload lifecycle must remain atomic in one hook. */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { checkImageFile, isImageFile } from "@/lib/imageAttachmentFiles.js";
import { toast } from "@/components/ui/toast.js";
import { nanoid } from "nanoid";
import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";
import { privacyBlockedNotice } from "@orvlet/shared/attachment-privacy";
import { assessArchive, describeArchiveForAttachment, imageAttachmentFormatProblem, listFolderForAttachment } from "@orvlet/shared";
import { WORKSPACE_FILE_DRAG_MIME } from "@/lib/workspaceFileDrag.js";
import { fileAttachmentSizeProblem } from "@/lib/fileAttachmentGuard.js";
import { hostImagePreparationFor, isHeicImageFile } from "@/lib/imageHostPreparation.js";
import {
  MAX_CHAT_ATTACHMENTS,
  UNREADABLE_ATTACHMENT_MESSAGE,
  MissingInlinePdfContentError,
  OversizedInlinePdfAttachmentError,
  OversizedInlineVideoAttachmentError,
  createChatComposerAttachment,
  createChatComposerPathAttachment,
  createClipboardTextAttachmentFilenameForDate,
  createClipboardTextPathComposerAttachment,
  formatAttachmentSize,
  revokeChatComposerAttachment,
  serializeChatComposerAttachment,
  shouldCreateClipboardTextAttachment,
  shouldPreferSpreadsheetClipboardText,
  type ChatComposerAttachment,
} from "@/lib/chatAttachments.js";
import {
  WHITEBOARD_ADD_TO_CHAT_EVENT,
  buildWhiteboardWorkspaceKey,
  createWhiteboardPngFile,
  isWhiteboardAddToChatEvent,
} from "@/lib/whiteboard.js";
import { useWhiteboardStore } from "@/store/whiteboardStore.js";
import {
  IMAGE_ADD_TO_CHAT_EVENT,
  announceImageComposerReady,
  composerAcceptsImage,
  isImageAddToChatEvent,
} from "@/lib/imageAddToChat.js";
import { registerImageComposerTarget } from "@/image-preview-editor/index.js";
import {
  PATHS_ADD_TO_CHAT_EVENT,
  composerAcceptsPaths,
  isPathsAddToChatEvent,
} from "@/lib/pathsAddToChat.js";
import { V4_DRAFT_SCOPE_ROOT } from "@/v4/composer/composerDraftStore.js";
import type { ChatComposerPasteEvent } from "@/LexicalChatInput.js";
import type { IPromptAttachmentTransferService } from "@orvlet/services";
import type { IPlatformService } from "@orvlet/shared";
import { usePlatform } from "@/hooks/usePlatform.js";
import { useServices } from "@/hooks/useServices.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { logger } from "@/logger.js";
import {
  exposeComposerAttachmentScopeKeyForE2E,
  readComposerAttachmentScope,
  updateComposerAttachmentScope,
  useComposerAttachmentUploadStore,
  type ComposerAttachmentUploadItem,
  type ComposerAttachmentUploadStatus,
} from "@/store/composerAttachmentUploadStore.js";
import { uploadComposerAttachment, type AttachmentPutFn } from "@/v4/composer/attachmentUpload.js";

const COMPOSER_ATTACHMENT_UPLOAD_CONCURRENCY = 2;
const COMPOSER_ATTACHMENT_AUTO_RETRY_DELAY_MS = 500;
const COMPOSER_ATTACHMENT_COMPLETE_VISIBLE_MS = 300;
/**
 * Maximum runtime-rebuild upload retries per attachment. Guards against unbounded retry loops if
 * the workspace runtime crashes repeatedly while leaving normal recovery unaffected.
 */
const COMPOSER_ATTACHMENT_REBUILD_RETRY_LIMIT = 5;
const EMPTY_COMPOSER_ATTACHMENTS: ComposerAttachmentUploadItem[] = [];
const REMOTE_ATTACHMENT_NOT_STAGED_ERROR_CODE = "remoteAttachmentNotStaged";
export type {
  ComposerAttachmentUploadItem,
  ComposerAttachmentUploadStatus,
} from "@/store/composerAttachmentUploadStore.js";

interface UploadTarget {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  attachmentPut: AttachmentPutFn;
  transferService: IPromptAttachmentTransferService;
}

interface UploadQueueEntry {
  scopeKey: string;
  attachmentId: string;
}

/** Locations macOS privacy protection refused (specs/attachment-privacy-blocks.md). */
export type AttachmentPrivacyNotice = { locations: string[]; paths: string[] };

interface ComposerAttachmentsApi {
  attachments: ComposerAttachmentUploadItem[];
  attachmentError: string | null;
  attachmentPrivacyNotice: AttachmentPrivacyNotice | null;
  dismissAttachmentPrivacyNotice: () => void;
  hasAttachments: boolean;
  hasUnreadyAttachments: boolean;
  composerDragKind: "attachment" | "workspace" | null;
  isDraggingOverComposer: boolean;
  attachmentInputRef: React.RefObject<HTMLInputElement | null>;
  /** Row 2503: picks a folder (Chromium's directory input) and attaches its listing as one attachment. */
  folderInputRef: React.RefObject<HTMLInputElement | null>;
  openAttachmentPicker: () => void;
  openFolderPicker: () => void;
  handleAttachmentInputChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  handleFolderInputChange: (event: React.ChangeEvent<HTMLInputElement>) => void;
  handlePaste: (event: ChatComposerPasteEvent) => void;
  handleDragOverComposer: (event: React.DragEvent<HTMLElement>) => void;
  handleDragLeaveComposer: (event: React.DragEvent<HTMLElement>) => void;
  handleDropComposer: (event: React.DragEvent<HTMLElement>) => void;
  handleWhiteboardMentionSelected: (boardId: string) => Promise<void>;
  /** Adds files (for example an exported sketch) through the same path as picked files. */
  addAttachmentFiles: (files: File[]) => void;
  /** Row 3137: attaches files already on disk by path (a restored stash). */
  addAttachmentLocalPaths: (paths: string[]) => void;
  removeAttachment: (id: string) => void;
  retryAttachment: (id: string) => void;
  /** After a successful send, clear only the frozen attachment IDs; it does not mean the user initially emptied the entire attachment area. */
  clearAttachments: (attachmentIds?: readonly string[]) => void;
  /** Queue refs taken over by the session have been restored to ready chips; this does not trigger upload/adopt. */
  restoreSessionOwnedAttachments: (attachments: readonly AttachmentRef[]) => boolean;
  /**
   * Row 1649: removes the ready attachments from the composer without revoking them, for the
   * cleared-draft slot; attachments still uploading are cleared as usual.
   */
  detachReadyAttachments: () => ComposerAttachmentUploadItem[];
  /** Row 1649: puts detached attachments back (a restored cleared draft). */
  reattachAttachments: (items: readonly ComposerAttachmentUploadItem[]) => void;
  /** Appends one session-owned ref as a ready chip for the next message; duplicates are a no-op success. */
  addSessionOwnedAttachment: (attachment: AttachmentRef) => boolean;
  /** Only ready refs are returned; when not ready, null is returned to prevent a second submit. */
  prepareForSend: () => Promise<AttachmentRef[] | null>;
  /** sendText is accepted only after transfer to the remote permanent content; the draft still holds the dispatch when sending fails. */
  adoptSentAttachments: (attachmentIds: readonly string[]) => Promise<void>;
  setAttachmentError: (message: string | null) => void;
}

interface UseComposerAttachmentsOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  scopeId: string;
  attachmentSessionId?: string | null;
  attachmentPut: AttachmentPutFn;
  onRuntimeRestart?: (listener: () => void) => () => void;
  /**
   * When a transport exposes runtime, prefer to use it instead of onRuntimeRestart.
   * When workspace-dispose arrives, split disposal and wakeup into two separate moments.
   */
  onRuntimeLifecycle?: (listener: (state: "available" | "unavailable") => void) => () => void;
  disabled?: boolean;
  /** Row 3132: the current draft length, so a paste that would pass the draft limit attaches instead. */
  getDraftLength?: () => number;
  /**
   * Consume global add-to-chat events (whiteboard, appshots, image editor, files).
   * Callers pass `listenAddToChatEvents && !disabled` (SessionPane gates this by pane focus).
   * Multiple SessionPane instances can remain mounted in SidePane; gating ensures only the focused
   * composer handles an add-to-chat event rather than silently inserting into background drafts.
   */
  listenAddToChatEvents?: boolean;
}

async function selectAttachmentLocalPaths(
  platform: Pick<IPlatformService, "selectFile" | "selectFiles">,
): Promise<string[]> {
  const selectedPaths = platform.selectFiles
    ? await platform.selectFiles()
    : await platform.selectFile().then((selectedPath) => (selectedPath ? [selectedPath] : []));
  return selectedPaths.filter((path) => path.trim().length > 0);
}

function buildScopeKey(
  workspacePath: string,
  workspaceIdentity: string | undefined,
  scopeId: string,
): string {
  return `${workspaceIdentity?.trim() || workspacePath}\u0000${scopeId}`;
}

function isAbortError(error: unknown): boolean {
  if (error instanceof Error && error.name === "AbortError") return true;
  return error instanceof Error && error.cause !== undefined ? isAbortError(error.cause) : false;
}

class RemoteAttachmentNotStagedError extends Error {
  readonly code = REMOTE_ATTACHMENT_NOT_STAGED_ERROR_CODE;
}

function isTransientAttachmentUploadError(error: unknown): boolean {
  if (isAbortError(error)) return false;
  if (error instanceof OversizedInlineVideoAttachmentError) return false;
  if (error instanceof OversizedInlinePdfAttachmentError) return false;
  if (error instanceof MissingInlinePdfContentError) return false;
  if (
    error instanceof Error &&
    "code" in error &&
    error.code === REMOTE_ATTACHMENT_NOT_STAGED_ERROR_CODE
  ) {
    return false;
  }
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes(UNREADABLE_ATTACHMENT_MESSAGE)) return false;
  // Older senders can still report missing content with the original wording.
  return !/(?:payloadTooLarge|invalidBase64|invalidServerProgress|frameTooLarge|permission|EACCES|ENOENT|not found|unsupported|Lack of attachments|Lack of readable content|The remote attachment is not completed)/iu.test(
    message,
  );
}

function progressPercent(uploadedBytes: number, totalBytes: number): number {
  if (totalBytes <= 0) return 0;
  return Math.min(99, Math.max(0, Math.floor((uploadedBytes / totalBytes) * 99)));
}

function isRemoteAttachmentTarget(
  target: Pick<UploadTarget, "remoteSessionId" | "workspaceIdentity">,
) {
  // Treat any non-empty workspaceIdentity or remoteSessionId as a remote target. workspaceIdentity
  // often arrives before remoteSessionId is populated; falling back to local zero-copy during that
  // window would hand the remote agent an unreadable local host path, so fail closed to remote staging.
  return Boolean(target.remoteSessionId?.trim() || target.workspaceIdentity?.trim());
}

export function useComposerAttachments(
  options: UseComposerAttachmentsOptions,
): ComposerAttachmentsApi {
  const settingsSnapshot = useOptionalSettingsSnapshot();
  const {
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    scopeId,
    attachmentSessionId = null,
    attachmentPut,
    onRuntimeRestart,
    onRuntimeLifecycle,
    disabled = false,
    listenAddToChatEvents = true,
    getDraftLength,
  } = options;
  const platform = usePlatform();
  const { promptAttachmentTransferService, environmentService } = useServices();
  // Largest image attachment (rows 2574/3193/3209): project override, then this device, then the
  // repository file's [settings] value for this workspace, then 10 MB. The repository tier is read
  // once per workspace; a read failure simply leaves that layer unset.
  const [repositoryImageMaxMb, setRepositoryImageMaxMb] = useState<number | undefined>(undefined);
  useEffect(() => {
    setRepositoryImageMaxMb(undefined);
    if (!environmentService || !workspacePath) return;
    let cancelled = false;
    void environmentService
      .getProjectEnvironment({
        workspacePath,
        ...(workspaceIdentity?.trim() ? { workspaceIdentity: workspaceIdentity.trim() } : {}),
      })
      .then((state) => {
        if (!cancelled && state.file.status === "ok") setRepositoryImageMaxMb(state.file.definition.settings?.imageAttachmentMaxMb);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [environmentService, workspaceIdentity, workspacePath]);
  const imageMaxMb =
    settingsSnapshot?.projectSettingOverrides?.[workspaceIdentity?.trim() || workspacePath]?.imageAttachmentMaxMb ??
    settingsSnapshot?.imageAttachmentMaxMb ??
    repositoryImageMaxMb ??
    10;
  const { intl } = useOrvletIntl();
  const scopeKey = buildScopeKey(workspacePath, workspaceIdentity, scopeId);
  exposeComposerAttachmentScopeKeyForE2E(scopeKey);

  const targetsRef = useRef(new Map<string, UploadTarget>());
  const uploadQueueRef = useRef<UploadQueueEntry[]>([]);
  const activeUploadsRef = useRef(0);
  const controllersRef = useRef(new Map<string, AbortController>());
  const completeTimersRef = useRef(new Map<string, number>());
  const retryTimersRef = useRef(new Map<string, number>());
  const pumpQueueRef = useRef<() => void>(() => {});
  const attachments = useComposerAttachmentUploadStore(
    (state) => state.scopes[scopeKey] ?? EMPTY_COMPOSER_ATTACHMENTS,
  );
  const [attachmentError, setAttachmentError] = useState<string | null>(null);
  const [attachmentPrivacyNotice, setAttachmentPrivacyNotice] =
    useState<AttachmentPrivacyNotice | null>(null);
  /**
   * Runtime generation counter. After a runtime restart, `attachmentSessionId` may remain unchanged
   * (for example, a resumed session), so depending only on `attachmentSessionId` would miss waking
   * attachments stuck in `waitingSession`.
   */
  const [restartEpoch, setRestartEpoch] = useState(0);
  const [composerDragKind, setComposerDragKind] = useState<"attachment" | "workspace" | null>(null);
  const isDraggingOverComposer = composerDragKind !== null;
  const attachmentInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const dragFeedbackTimerRef = useRef<number | null>(null);

  targetsRef.current.set(scopeKey, {
    sessionId: attachmentSessionId,
    workspacePath,
    workspaceIdentity,
    remoteSessionId,
    attachmentPut,
    transferService: promptAttachmentTransferService,
  });

  const commitScope = useCallback(
    (
      targetScopeKey: string,
      update: (current: ComposerAttachmentUploadItem[]) => ComposerAttachmentUploadItem[],
    ) => {
      updateComposerAttachmentScope(targetScopeKey, update);
    },
    [],
  );

  const updateItem = useCallback(
    (
      targetScopeKey: string,
      attachmentId: string,
      update: (item: ComposerAttachmentUploadItem) => ComposerAttachmentUploadItem,
    ) => {
      commitScope(targetScopeKey, (current) =>
        current.map((item) => (item.id === attachmentId ? update(item) : item)),
      );
    },
    [commitScope],
  );

  const enqueueUpload = useCallback((targetScopeKey: string, attachmentId: string) => {
    const exists = uploadQueueRef.current.some(
      (entry) => entry.scopeKey === targetScopeKey && entry.attachmentId === attachmentId,
    );
    if (!exists) uploadQueueRef.current.push({ scopeKey: targetScopeKey, attachmentId });
    queueMicrotask(() => pumpQueueRef.current());
  }, []);

  const finishWithReady = useCallback(
    (targetScopeKey: string, attachmentId: string, ref: AttachmentRef, staged: boolean) => {
      updateItem(targetScopeKey, attachmentId, (item) => ({
        ...item,
        uploadStatus: "ready",
        uploadProgress: 100,
        uploadError: undefined,
        uploadErrorKind: undefined,
        attachmentRef: ref,
        staged,
        showComplete: !item.localZeroCopy,
      }));
      const timerKey = `${targetScopeKey}\u0000${attachmentId}`;
      const previousTimer = completeTimersRef.current.get(timerKey);
      if (previousTimer !== undefined) window.clearTimeout(previousTimer);
      const timer = window.setTimeout(() => {
        completeTimersRef.current.delete(timerKey);
        updateItem(targetScopeKey, attachmentId, (item) => ({
          ...item,
          showComplete: false,
        }));
      }, COMPOSER_ATTACHMENT_COMPLETE_VISIBLE_MS);
      completeTimersRef.current.set(timerKey, timer);
    },
    [updateItem],
  );

  const runUpload = useCallback(
    async (targetScopeKey: string, attachmentId: string, target: UploadTarget) => {
      const controllerKey = `${targetScopeKey}\u0000${attachmentId}`;
      const controller = new AbortController();
      controllersRef.current.set(controllerKey, controller);
      updateItem(targetScopeKey, attachmentId, (item) => ({
        ...item,
        uploadStatus: "uploading",
        uploadProgress: Math.min(item.uploadProgress, 99),
        uploadError: undefined,
        uploadErrorKind: undefined,
      }));
      let progressSubscription: { dispose(): void } | null = null;
      try {
        const item = readComposerAttachmentScope(targetScopeKey).find(
          (candidate) => candidate.id === attachmentId,
        );
        if (!item || !target.sessionId) return;
        if (item.localPath && isRemoteAttachmentTarget(target)) {
          if (!target.remoteSessionId) {
            updateItem(targetScopeKey, attachmentId, (current) => ({
              ...current,
              uploadStatus: "waitingSession",
            }));
            return;
          }
          progressSubscription = target.transferService.onDynamicProgress(item.operationId)(
            (progress) => {
              if (controllersRef.current.get(controllerKey) !== controller) return;
              updateItem(targetScopeKey, attachmentId, (current) => ({
                ...current,
                uploadStatus: progress.phase === "committing" ? "committing" : current.uploadStatus,
                uploadProgress: Math.max(
                  current.uploadProgress,
                  progressPercent(progress.uploadedBytes, progress.totalBytes),
                ),
              }));
            },
          );
          const result = await target.transferService.stage({
            operationId: item.operationId,
            sessionId: target.sessionId,
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
            remoteSessionId: target.remoteSessionId,
            localPath: item.localPath,
            fileName: item.filename,
            mime: item.mimeType,
            sizeBytes: item.sizeBytes,
          });
          if (controllersRef.current.get(controllerKey) !== controller) return;
          // If the remote ServiceAccessor fell back to the local transfer service and returned
          // staged:false with a host localPath, the remote agent cannot read that path; abort upload.
          if (!result.staged) {
            throw new RemoteAttachmentNotStagedError(
              intl.formatMessage({
                id: "chat.attachments.upload.remoteMaterializationRequired",
              }),
            );
          }
          finishWithReady(
            targetScopeKey,
            attachmentId,
            {
              ref: result.ref,
              fileName: item.filename,
              mime: item.mimeType,
              bytes: result.bytes,
            },
            result.staged,
          );
          return;
        }

        const serialized = await serializeChatComposerAttachment(item);
        const ref = await uploadComposerAttachment(
          target.attachmentPut,
          target.sessionId,
          serialized,
          {
            signal: controller.signal,
            onProgress(progress) {
              if (controllersRef.current.get(controllerKey) !== controller) return;
              updateItem(targetScopeKey, attachmentId, (current) => ({
                ...current,
                uploadStatus: progress.phase === "committing" ? "committing" : "uploading",
                uploadProgress: Math.max(
                  current.uploadProgress,
                  progressPercent(progress.uploadedBytes, progress.totalBytes),
                ),
              }));
            },
          },
        );
        if (!ref) throw new Error(UNREADABLE_ATTACHMENT_MESSAGE);
        if (controllersRef.current.get(controllerKey) !== controller) return;
        finishWithReady(targetScopeKey, attachmentId, ref, false);
      } catch (error) {
        if (controllersRef.current.get(controllerKey) !== controller || controller.signal.aborted) {
          return;
        }
        const current = readComposerAttachmentScope(targetScopeKey).find(
          (candidate) => candidate.id === attachmentId,
        );
        if (!current) return;
        // Format structured attachment-size errors with UI locale messages consistent with chatAttachments.
        const message =
          error instanceof OversizedInlineVideoAttachmentError
            ? intl.formatMessage(
                { id: "chat.attachments.oversizedInlineVideo" },
                {
                  filename: error.filename,
                  size: formatAttachmentSize(error.sizeBytes),
                  maxSize: formatAttachmentSize(error.maxSizeBytes),
                },
              )
            : error instanceof OversizedInlinePdfAttachmentError
              ? intl.formatMessage(
                  { id: "chat.attachments.oversizedInlinePdf" },
                  {
                    filename: error.filename,
                    size: formatAttachmentSize(error.sizeBytes),
                    maxSize: formatAttachmentSize(error.maxSizeBytes),
                  },
                )
              : error instanceof MissingInlinePdfContentError
                ? intl.formatMessage(
                    { id: "chat.attachments.missingInlinePdfContent" },
                    { filename: error.filename },
                  )
                : error instanceof Error
                  ? error.message
                  : String(error);
        const transient = isTransientAttachmentUploadError(error);
        if (transient && current.autoRetryCount < 1) {
          updateItem(targetScopeKey, attachmentId, (item) => ({
            ...item,
            uploadStatus: "queued",
            uploadProgress: 0,
            uploadError: message,
            uploadErrorKind: "transient",
            autoRetryCount: item.autoRetryCount + 1,
          }));
          const timerKey = `${targetScopeKey}\u0000${attachmentId}`;
          const timer = window.setTimeout(() => {
            retryTimersRef.current.delete(timerKey);
            enqueueUpload(targetScopeKey, attachmentId);
          }, COMPOSER_ATTACHMENT_AUTO_RETRY_DELAY_MS);
          retryTimersRef.current.set(timerKey, timer);
        } else {
          updateItem(targetScopeKey, attachmentId, (item) => ({
            ...item,
            uploadStatus: "failed",
            uploadProgress: Math.min(item.uploadProgress, 99),
            uploadError: message,
            uploadErrorKind: transient ? "transient" : "permanent",
          }));
          logger.warn("[v4-composer-attachments] Attachment upload failed", {
            attachmentId,
            error: message,
            scopeKey: targetScopeKey,
          });
        }
      } finally {
        progressSubscription?.dispose();
        if (controllersRef.current.get(controllerKey) === controller) {
          controllersRef.current.delete(controllerKey);
        }
        activeUploadsRef.current = Math.max(0, activeUploadsRef.current - 1);
        pumpQueueRef.current();
      }
    },
    [enqueueUpload, finishWithReady, intl, updateItem],
  );

  const pumpQueue = useCallback(() => {
    while (
      activeUploadsRef.current < COMPOSER_ATTACHMENT_UPLOAD_CONCURRENCY &&
      uploadQueueRef.current.length > 0
    ) {
      const entry = uploadQueueRef.current.shift();
      if (!entry) break;
      const item = readComposerAttachmentScope(entry.scopeKey).find(
        (candidate) => candidate.id === entry.attachmentId,
      );
      if (!item || (item.uploadStatus !== "queued" && item.uploadStatus !== "waitingSession")) {
        continue;
      }
      const target = targetsRef.current.get(entry.scopeKey);
      const waitingForRemoteSession = Boolean(
        target && item.localPath && isRemoteAttachmentTarget(target) && !target.remoteSessionId,
      );
      if (!target?.sessionId || waitingForRemoteSession) {
        updateItem(entry.scopeKey, entry.attachmentId, (current) => ({
          ...current,
          uploadStatus: "waitingSession",
        }));
        continue;
      }
      activeUploadsRef.current += 1;
      void runUpload(entry.scopeKey, entry.attachmentId, target);
    }
  }, [runUpload, updateItem]);
  pumpQueueRef.current = pumpQueue;

  useEffect(() => {
    const current = readComposerAttachmentScope(scopeKey);
    const remoteTargetReady =
      !isRemoteAttachmentTarget({ remoteSessionId, workspaceIdentity }) || Boolean(remoteSessionId);
    if (attachmentSessionId && remoteTargetReady) {
      for (const item of current) {
        if (item.uploadStatus === "waitingSession") {
          updateItem(scopeKey, item.id, (candidate) => ({
            ...candidate,
            uploadStatus: "queued",
          }));
          enqueueUpload(scopeKey, item.id);
        }
      }
    }
  }, [
    attachmentSessionId,
    enqueueUpload,
    remoteSessionId,
    restartEpoch,
    scopeKey,
    updateItem,
    workspaceIdentity,
  ]);

  /**
   * Cancels in-flight uploads and remote staging, returning attachments to `waitingSession` until
   * the replacement session is ready. With `silent=true`, avoid setting a transient error banner
   * during automatic recovery/prewarm rebuilds because `waitingSession` already shows its own state.
   */
  const invalidateAttachmentsForRuntimeChange = useCallback(
    ({ silent }: { silent: boolean }) => {
      for (const [targetScopeKey, items] of Object.entries(
        useComposerAttachmentUploadStore.getState().scopes,
      )) {
        const target = targetsRef.current.get(targetScopeKey);
        if (!target) continue;
        for (const item of items) {
          if (
            item.referenceOwnership === "session" ||
            item.localZeroCopy ||
            item.uploadStatus === "failed"
          ) {
            continue;
          }
          const key = `${targetScopeKey}\u0000${item.id}`;
          controllersRef.current.get(key)?.abort();
          controllersRef.current.delete(key);
          if (item.staged) void target?.transferService.cleanup(item.operationId).catch(() => {});
          if (item.runtimeRebuildRetryCount >= COMPOSER_ATTACHMENT_REBUILD_RETRY_LIMIT) {
            // Exhausting rebuild retries is a real failure and must be shown to the user even in silent mode.
            updateItem(targetScopeKey, item.id, (current) => ({
              ...current,
              uploadStatus: "failed",
              uploadProgress: 0,
              uploadError: intl.formatMessage({
                id: "chat.attachments.upload.runtimeRestarted",
              }),
              uploadErrorKind: "runtimeRestarted",
              attachmentRef: undefined,
              staged: false,
              adopted: false,
              showComplete: false,
            }));
            continue;
          }
          // `targetsRef` still holds the previous sessionId until the next render, so re-queuing
          // immediately would hit sessionNotFound. Park items in `waitingSession` so `restartEpoch`
          // or the new `attachmentSessionId` re-enqueues them once the session is available.
          updateItem(targetScopeKey, item.id, (current) => ({
            ...current,
            uploadStatus: "waitingSession",
            uploadProgress: 0,
            ...(silent
              ? { uploadError: undefined, uploadErrorKind: undefined }
              : {
                  uploadError: intl.formatMessage({
                    id: "chat.attachments.upload.runtimeRestarted",
                  }),
                  uploadErrorKind: "runtimeRestarted" as const,
                }),
            attachmentRef: undefined,
            staged: false,
            adopted: false,
            showComplete: false,
            runtimeRebuildRetryCount: current.runtimeRebuildRetryCount + 1,
          }));
        }
      }
    },
    [intl, updateItem],
  );

  useEffect(() => {
    // Subscribe to at most one lifecycle channel so the same restart does not cancel uploads twice and burn a retry.
    if (onRuntimeLifecycle) {
      return onRuntimeLifecycle((state) => {
        if (state === "unavailable") {
          // Separate teardown from wake-up: the old CLI process is gone and the replacement is not
          // ready yet, so bumping `restartEpoch` here would immediately re-enqueue against a dead
          // process (especially for resumed sessions whose sessionId stays unchanged).
          invalidateAttachmentsForRuntimeChange({ silent: true });
          return;
        }
        // Draft sessions wake via the new prewarmed `attachmentSessionId`; resumed sessions wake here.
        setRestartEpoch((current) => current + 1);
      });
    }
    if (!onRuntimeRestart) return;
    return onRuntimeRestart(() => {
      invalidateAttachmentsForRuntimeChange({ silent: false });
      // Decouple cancellation from wake-up: cancel here and let the `restartEpoch` effect re-enqueue.
      setRestartEpoch((current) => current + 1);
    });
  }, [invalidateAttachmentsForRuntimeChange, onRuntimeLifecycle, onRuntimeRestart]);

  const showAttachmentLimitWarning = useCallback(() => {
    // Show a deduplicated warning toast whenever adding files exceeds the per-composer limit.
    toast(
      intl.formatMessage(
        { id: "chat.attachments.maxFiles" },
        { count: String(MAX_CHAT_ATTACHMENTS) },
      ),
      { variant: "warning", position: "bottom-center", dedupeKey: `attachment-limit:${scopeKey}` },
    );
  }, [intl, scopeKey]);
  const showAttachmentLimitWarningRef = useRef(showAttachmentLimitWarning);
  showAttachmentLimitWarningRef.current = showAttachmentLimitWarning;

  const addPreparedAttachments = useCallback(
    (candidates: ChatComposerAttachment[]) => {
      // GIF and WebP attach like PNG and JPEG; other image formats get one clear error (row 1938).
      const selectedAttachments: ChatComposerAttachment[] = [];
      for (const candidate of candidates) {
        const problem = imageAttachmentFormatProblem(candidate);
        if (!problem) {
          selectedAttachments.push(candidate);
          continue;
        }
        revokeChatComposerAttachment(candidate);
        setAttachmentError(problem);
        toast(problem, { variant: "warning", position: "bottom-center", dedupeKey: `attachment-format:${candidate.filename}` });
      }
      if (selectedAttachments.length === 0) return;
      const current = readComposerAttachmentScope(scopeKey);
      const remainingSlots = MAX_CHAT_ATTACHMENTS - current.length;
      if (remainingSlots <= 0) {
        selectedAttachments.forEach(revokeChatComposerAttachment);
        showAttachmentLimitWarning();
        return;
      }
      const accepted = selectedAttachments.slice(0, remainingSlots);
      selectedAttachments.slice(remainingSlots).forEach(revokeChatComposerAttachment);
      const target = targetsRef.current.get(scopeKey);
      const items: ComposerAttachmentUploadItem[] = accepted.map((attachment) => {
        // workspaceIdentity often arrives before remoteSessionId; never downgrade to local zero-copy during that window.
        const localZeroCopy = Boolean(
          attachment.localPath && target && !isRemoteAttachmentTarget(target),
        );
        return {
          ...attachment,
          referenceOwnership: "composer",
          operationId: `prompt-attachment-${attachment.id}`,
          uploadStatus: localZeroCopy ? "ready" : target?.sessionId ? "queued" : "waitingSession",
          uploadProgress: localZeroCopy ? 100 : 0,
          ...(localZeroCopy && attachment.localPath
            ? {
                attachmentRef: {
                  ref: attachment.localPath,
                  fileName: attachment.filename,
                  mime: attachment.mimeType,
                  bytes: attachment.sizeBytes,
                },
              }
            : {}),
          autoRetryCount: 0,
          runtimeRebuildRetryCount: 0,
          staged: false,
          adopted: false,
          showComplete: false,
          localZeroCopy,
        };
      });
      commitScope(scopeKey, (existing) => [...existing, ...items]);
      setAttachmentError(null);
      if (selectedAttachments.length > remainingSlots) showAttachmentLimitWarning();
      for (const item of items) {
        if (item.uploadStatus === "queued") enqueueUpload(scopeKey, item.id);
      }
    },
    [commitScope, enqueueUpload, scopeKey, showAttachmentLimitWarning],
  );

  // specs/attachment-privacy-blocks.md: a non-blocking notice for local paths macOS privacy
  // protection refuses. The attachment itself is kept; the agent's read reports it as blocked.
  const notePrivacyBlockedPaths = useCallback(
    (paths: readonly (string | undefined)[]) => {
      const localPaths = paths.filter((path): path is string => Boolean(path));
      if (localPaths.length === 0 || !platform.probeAttachmentAccess) return;
      const target = targetsRef.current.get(scopeKey);
      if (target && isRemoteAttachmentTarget(target)) return;
      void platform
        .probeAttachmentAccess(localPaths)
        .then((probes) => {
          const notice = privacyBlockedNotice(probes);
          if (notice) setAttachmentPrivacyNotice(notice);
        })
        .catch((error) => {
          logger.warn("[v4-composer-attachments] Attachment access probe failed", error);
        });
    },
    [platform, scopeKey],
  );

  const addAttachmentFilesRef = useRef<(files: File[], skipHost?: boolean) => void>(() => undefined);
  const removeAttachmentRef = useRef<(id: string) => void>(() => undefined);
  // Row 3133: HEIC/HEIF becomes JPEG and an image over the limit is downscaled by the host, then attached.
  const prepareImagesOnHost = useCallback(
    (files: File[]) => {
      const maxBytes = imageMaxMb * 1024 * 1024;
      const hostFiles: Array<{ file: File; path: string }> = [];
      const rest: File[] = [];
      for (const file of files) {
        let path: string | undefined;
        if (platform.prepareImageAttachment && hostImagePreparationFor(file, maxBytes)) {
          try {
            path = platform.getPathForFile?.(file)?.trim() || undefined;
          } catch {
            path = undefined;
          }
        }
        if (path) hostFiles.push({ file, path });
        else rest.push(file);
      }
      if (rest.length > 0) addAttachmentFilesRef.current(rest, true);
      if (hostFiles.length === 0) return;
      void Promise.all(
        hostFiles.map(async ({ file, path }) => {
          try {
            const result = await platform.prepareImageAttachment!({
              sourcePath: path,
              maxBytes,
              forceJpeg: isHeicImageFile(file),
            });
            const label = result.action === "converted" ? "converted to JPEG" : `downscaled to ${result.width} by ${result.height} to fit the ${imageMaxMb} MB image limit`;
            toast(`${file.name} was ${label}.`, { variant: "info", position: "bottom-center", dedupeKey: `image-prepared:${file.name}` });
            return createChatComposerPathAttachment(result.localPath);
          } catch (error) {
            logger.warn("[v4-composer-attachments] The host could not prepare the image", error);
            toast(`${file.name} could not be prepared: ${error instanceof Error ? error.message : String(error)}`, { variant: "warning", position: "bottom-center" });
            return null;
          }
        }),
      ).then((prepared) => {
        const attachments = prepared.filter((item): item is ChatComposerAttachment => item !== null);
        if (attachments.length > 0) addPreparedAttachments(attachments);
      });
    },
    [addPreparedAttachments, imageMaxMb, platform],
  );

  const addAttachmentFiles = useCallback(
    (allFiles: File[], skipHost = false) => {
      // Any file type attaches up to a stated size (specs/file-attachments-any-type.md); larger ones are refused.
      const hostPrepared = skipHost ? [] : allFiles.filter((file) => platform.prepareImageAttachment && hostImagePreparationFor(file, imageMaxMb * 1024 * 1024));
      if (hostPrepared.length > 0) {
        prepareImagesOnHost(allFiles);
        return;
      }
      const selectedFiles = allFiles.filter((file) => {
        const problem = fileAttachmentSizeProblem(file.name || "file", file.size);
        if (problem) toast(problem, { variant: "warning", position: "bottom-center", dedupeKey: `attachment-size:${file.name}` });
        return !problem;
      });
      if (selectedFiles.length === 0) return;
      const addNow = (files: File[]) => {
        const prepared = files.map((file) => {
          let localPath: string | undefined;
          try {
            const resolvedPath = platform.getPathForFile?.(file);
            localPath = resolvedPath?.trim() ? resolvedPath : undefined;
          } catch (error) {
            // Electron 32+ requires preload `webUtils` to resolve local paths; fall back to Web bytes if unavailable.
            logger.warn("[v4-composer-attachments] Could not resolve the local file path", error);
          }
          return createChatComposerAttachment(file, localPath);
        });
        addPreparedAttachments(prepared);
        notePrivacyBlockedPaths(prepared.map((attachment) => attachment.localPath));
      };
      // Images are checked first (specs/image-attachment-guard.md): too large, an unsupported type or a file
      // that is not a readable image is refused with its reason instead of failing the next request.
      const isZip = (file: File) => /\.zip$/iu.test(file.name) || file.type === "application/zip";
      // Row 2503: a zip is one attachment whose content is its entry listing, never the archive bytes. The
      // central directory is inspected without extracting (specs/archive-attachments.md): bombs, nested
      // archives and paths that escape the folder are refused with their reason.
      if (selectedFiles.some(isZip)) {
        const listZip = async (file: File): Promise<ChatComposerAttachment | string> => {
          let result;
          try {
            result = assessArchive(new Uint8Array(await file.arrayBuffer()));
          } catch {
            return `${file.name} could not be read. It may have been moved or deleted.`;
          }
          if (!result.ok) return `${file.name}: ${result.reason}`;
          const text = describeArchiveForAttachment(file.name, result.entries, result.listing, result.totalUncompressedBytes);
          const temp = await platform.createTempTextAttachment?.({
            text,
            filename: `${file.name} contents.txt`,
          });
          if (!temp) return "This platform cannot attach an archive listing.";
          // A plain text attachment: the agent inlines it, so the model reads the entry list itself.
          return createChatComposerPathAttachment(temp.localPath);
        };
        void Promise.all(
          selectedFiles.map(async (file) => {
            if (!isZip(file)) {
              return { ok: true as const, file };
            }
            try {
              const listed = await listZip(file);
              return typeof listed === "string"
                ? { ok: false as const, message: listed }
                : { ok: true as const, attachment: listed };
            } catch (error) {
              logger.warn("[v4-composer-attachments] Reading the archive failed", error);
              return { ok: false as const, message: `${file.name} could not be read.` };
            }
          }),
        ).then((outcomes) => {
          const files: File[] = [];
          const prepared: ChatComposerAttachment[] = [];
          outcomes.forEach((outcome) => {
            if (!outcome.ok) {
              toast(outcome.message, { variant: "warning", position: "bottom-center" });
              return;
            }
            if ("file" in outcome && outcome.file) files.push(outcome.file);
            else if ("attachment" in outcome) prepared.push(outcome.attachment);
          });
          if (files.length > 0) {
            const plain = files.map((file) => createChatComposerAttachment(file, platform.getPathForFile?.(file) ?? undefined));
            prepared.push(...plain);
            notePrivacyBlockedPaths(plain.map((attachment) => attachment.localPath));
          }
          addPreparedAttachments(prepared);
        });
        return;
      }
      if (!selectedFiles.some(isImageFile)) {
        addNow(selectedFiles);
        return;
      }
      void Promise.all(selectedFiles.map((file) => checkImageFile(file, imageMaxMb * 1024 * 1024))).then((outcomes) => {
        const accepted: File[] = [];
        outcomes.forEach((outcome, index) => {
          if (outcome.ok) accepted.push(selectedFiles[index]!);
          else toast(outcome.message, { variant: "warning", position: "bottom-center" });
        });
        addNow(accepted);
      });
    },
    [addPreparedAttachments, imageMaxMb, notePrivacyBlockedPaths, platform, prepareImagesOnHost],
  );
  addAttachmentFilesRef.current = addAttachmentFiles;

  const addAttachmentLocalPaths = useCallback(
    (selectedPaths: string[]) => {
      addPreparedAttachments(selectedPaths.map(createChatComposerPathAttachment));
      notePrivacyBlockedPaths(selectedPaths);
    },
    [addPreparedAttachments, notePrivacyBlockedPaths],
  );

  const openAttachmentPicker = useCallback(() => {
    if (readComposerAttachmentScope(scopeKey).length >= MAX_CHAT_ATTACHMENTS) {
      showAttachmentLimitWarning();
      return;
    }
    if (!platform.canSelectFilePath) {
      attachmentInputRef.current?.click();
      return;
    }
    void selectAttachmentLocalPaths(platform)
      .then((paths) => addAttachmentLocalPaths(paths))
      .catch((error) => {
        logger.warn("[v4-composer-attachments] Choosing the path failed", error);
        setAttachmentError(
          intl.formatMessage(
            { id: "chat.attachments.readFailed" },
            { message: error instanceof Error ? error.message : String(error) },
          ),
        );
      });
  }, [addAttachmentLocalPaths, intl, platform, scopeKey, showAttachmentLimitWarning]);

  const handleAttachmentInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = "";
      addAttachmentFiles(files);
    },
    [addAttachmentFiles],
  );

  // Row 2503: a chosen folder is one attachment whose content is its listing. Chromium hands the composer
  // every file's relative path and size, so nothing is read from disk and a huge folder is refused whole.
  const openFolderPicker = useCallback(() => {
    if (readComposerAttachmentScope(scopeKey).length >= MAX_CHAT_ATTACHMENTS) {
      showAttachmentLimitWarning();
      return;
    }
    folderInputRef.current?.click();
  }, [scopeKey, showAttachmentLimitWarning]);

  const handleFolderInputChange = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(event.currentTarget.files ?? []);
      event.currentTarget.value = "";
      if (files.length === 0) return;
      const relative = (file: File) =>
        (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
      const folderName = relative(files[0]!).split("/")[0] || files[0]!.name;
      const result = listFolderForAttachment(
        folderName,
        files.map((file) => ({ path: relative(file), sizeBytes: file.size })),
      );
      if (!result.ok) {
        toast(`${folderName}: ${result.reason}`, { variant: "warning", position: "bottom-center" });
        return;
      }
      void (async () => {
        try {
          const temp = await platform.createTempTextAttachment?.({
            text: result.listing,
            filename: `${folderName} contents.txt`,
          });
          if (!temp) throw new Error("This platform cannot attach a folder listing.");
          addPreparedAttachments([createChatComposerPathAttachment(temp.localPath)]);
        } catch (error) {
          logger.warn("[v4-composer-attachments] Attaching the folder listing failed", error);
          setAttachmentError(error instanceof Error ? error.message : String(error));
        }
      })();
    },
    [addPreparedAttachments, platform],
  );

  const handlePaste = useCallback(
    (event: ChatComposerPasteEvent) => {
      if (disabled || !event.clipboardData) return;
      const files = Array.from(event.clipboardData.files);
      const text = event.clipboardData.getData("text/plain");
      const html = event.clipboardData.getData("text/html");
      const prefersSpreadsheetText =
        files.length > 0 && shouldPreferSpreadsheetClipboardText(text, html);
      if (files.length > 0) {
        logger.debug("[v4-composer-attachments] Detected clipboard file payload", {
          clipboardTypes: Array.from(event.clipboardData.types),
          fileTypes: files.map((file) => file.type),
          prefersSpreadsheetText,
          textLength: text.length,
        });
      }
      if (files.length > 0 && !prefersSpreadsheetText) {
        event.preventDefault();
        event.stopPropagation?.();
        addAttachmentFiles(files);
        return;
      }
      if (!shouldCreateClipboardTextAttachment(text, getDraftLength?.() ?? 0)) return;
      event.preventDefault();
      event.stopPropagation?.();
      void (async () => {
        try {
          const attachment = await platform.createTempTextAttachment?.({
            text,
            filename: createClipboardTextAttachmentFilenameForDate(),
          });
          if (!attachment) throw new Error("The current platform does not support temporary text attachments");
          addPreparedAttachments([createClipboardTextPathComposerAttachment(text, attachment)]);
        } catch (error) {
          logger.warn("[v4-composer-attachments] Could not create a temporary text attachment", error);
          setAttachmentError(
            intl.formatMessage(
              { id: "chat.attachments.readFailed" },
              { message: error instanceof Error ? error.message : String(error) },
            ),
          );
        }
      })();
    },
    [addAttachmentFiles, addPreparedAttachments, disabled, getDraftLength, intl, platform],
  );

  const clearDragFeedbackTimer = useCallback(() => {
    if (dragFeedbackTimerRef.current !== null) {
      window.clearTimeout(dragFeedbackTimerRef.current);
      dragFeedbackTimerRef.current = null;
    }
  }, []);
  const resetComposerDragFeedback = useCallback(() => {
    clearDragFeedbackTimer();
    setComposerDragKind(null);
  }, [clearDragFeedbackTimer]);
  const scheduleComposerDragFeedbackReset = useCallback(() => {
    clearDragFeedbackTimer();
    dragFeedbackTimerRef.current = window.setTimeout(resetComposerDragFeedback, 300);
  }, [clearDragFeedbackTimer, resetComposerDragFeedback]);

  useEffect(() => {
    const handleDocumentDragLeave = (event: DragEvent) => {
      if (event.relatedTarget === null) resetComposerDragFeedback();
    };
    window.addEventListener("dragend", resetComposerDragFeedback);
    window.addEventListener("drop", resetComposerDragFeedback);
    window.addEventListener("blur", resetComposerDragFeedback);
    document.addEventListener("dragleave", handleDocumentDragLeave);
    return () => {
      clearDragFeedbackTimer();
      window.removeEventListener("dragend", resetComposerDragFeedback);
      window.removeEventListener("drop", resetComposerDragFeedback);
      window.removeEventListener("blur", resetComposerDragFeedback);
      document.removeEventListener("dragleave", handleDocumentDragLeave);
    };
  }, [clearDragFeedbackTimer, resetComposerDragFeedback]);

  const handleDragOverComposer = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      const types = Array.from(event.dataTransfer.types);
      const hasFiles = Array.from(event.dataTransfer.items ?? []).some(
        (item) => item.kind === "file",
      );
      if (!hasFiles && !types.includes("Files") && !types.includes(WORKSPACE_FILE_DRAG_MIME)) {
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "copy";
      setComposerDragKind(types.includes(WORKSPACE_FILE_DRAG_MIME) ? "workspace" : "attachment");
      scheduleComposerDragFeedbackReset();
    },
    [scheduleComposerDragFeedbackReset],
  );
  const handleDragLeaveComposer = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      const nextTarget = event.relatedTarget;
      if (!(nextTarget instanceof Node && event.currentTarget.contains(nextTarget))) {
        resetComposerDragFeedback();
      }
    },
    [resetComposerDragFeedback],
  );
  const handleDropComposer = useCallback(
    (event: React.DragEvent<HTMLElement>) => {
      if (Array.from(event.dataTransfer.types).includes(WORKSPACE_FILE_DRAG_MIME)) {
        event.preventDefault();
        resetComposerDragFeedback();
        return;
      }
      const files = Array.from(event.dataTransfer.files);
      if (files.length > 0) {
        event.preventDefault();
        addAttachmentFiles(files);
      }
      resetComposerDragFeedback();
    },
    [addAttachmentFiles, resetComposerDragFeedback],
  );

  const addWhiteboardToChat = useCallback(
    async (boardId: string) => {
      const board = useWhiteboardStore.getState().getBoard({
        boardId,
        workspaceIdentity,
        workspacePath,
      });
      if (!board) {
        setAttachmentError(intl.formatMessage({ id: "whiteboard.exportMissing" }));
        return;
      }
      try {
        addAttachmentFiles([createWhiteboardPngFile(board)]);
      } catch (error) {
        setAttachmentError(
          intl.formatMessage(
            { id: "whiteboard.exportFailed" },
            { message: error instanceof Error ? error.message : String(error) },
          ),
        );
      }
    },
    [addAttachmentFiles, intl, workspaceIdentity, workspacePath],
  );
  const handleWhiteboardMentionSelected = useCallback(
    async (boardId: string) => addWhiteboardToChat(boardId),
    [addWhiteboardToChat],
  );
  useEffect(() => {
    // Mirror useWebElementContexts: SidePane may keep multiple SessionPane instances mounted, so
    // only the focused composer (`listenAddToChatEvents`) consumes add-to-chat events to avoid
    // duplicating attachments across hidden panes.
    if (!listenAddToChatEvents || typeof window === "undefined") return;
    const handle = (event: Event) => {
      if (!isWhiteboardAddToChatEvent(event)) return;
      if (
        buildWhiteboardWorkspaceKey(event.detail) !==
        buildWhiteboardWorkspaceKey({ workspacePath, workspaceIdentity })
      ) {
        return;
      }
      event.preventDefault();
      void addWhiteboardToChat(event.detail.boardId);
    };
    window.addEventListener(WHITEBOARD_ADD_TO_CHAT_EVENT, handle);
    return () => window.removeEventListener(WHITEBOARD_ADD_TO_CHAT_EVENT, handle);
  }, [addWhiteboardToChat, listenAddToChatEvents, workspaceIdentity, workspacePath]);
  useEffect(() => {
    // Appshots and the Browser pane's element crop (specs/appshots.md, specs/browser-use.md): only
    // the listening composer takes the image, like the whiteboard above.
    if (!listenAddToChatEvents || typeof window === "undefined") return;
    const handle = (event: Event) => {
      if (!isImageAddToChatEvent(event)) return;
      const composerKey = workspaceIdentity?.trim() || workspacePath;
      if (!composerAcceptsImage(event.detail, composerKey)) return;
      event.preventDefault();
      try {
        addAttachmentFiles([event.detail.file]);
      } catch (error) {
        logger.warn("[v4-composer-attachments] adding an image failed", error);
      }
    };
    window.addEventListener(IMAGE_ADD_TO_CHAT_EVENT, handle);
    // A pending Appshot attaches to whichever composer mounts next (specs/appshots.md, row 3151).
    announceImageComposerReady();
    return () => window.removeEventListener(IMAGE_ADD_TO_CHAT_EVENT, handle);
  }, [addAttachmentFiles, listenAddToChatEvents, workspaceIdentity, workspacePath]);

  useEffect(() => {
    // Image preview annotation/redaction editor (specs/image-canvas.md, row 3464): register the
    // active editable composer so "Add to chat" captures this exact task scope before async PNG
    // export and invalidates captured handles on unmount, disable, blur, or task switch.
    if (!listenAddToChatEvents || disabled || typeof window === "undefined") return;
    return registerImageComposerTarget({
      append: (file, editedSrc) => {
        const attached = readComposerAttachmentScope(scopeKey);
        const edited = editedSrc ? attached.find((item) => item.objectUrl === editedSrc) : undefined;
        if (!edited && attached.length >= MAX_CHAT_ATTACHMENTS) {
          showAttachmentLimitWarningRef.current();
          return false;
        }
        const sizeProblem = fileAttachmentSizeProblem(file.name || "image.png", file.size);
        if (sizeProblem) {
          toast(sizeProblem, {
            variant: "warning",
            position: "bottom-center",
            dedupeKey: `attachment-size:${file.name}`,
          });
          return false;
        }
        // The edited draft image goes first: a redacted copy must never travel with its original.
        if (edited) removeAttachmentRef.current(edited.id);
        addAttachmentFilesRef.current([file]);
        return true;
      },
    });
  }, [disabled, listenAddToChatEvents, scopeKey]);

  useEffect(() => {
    // Files opened with Orvlet (specs/dock-file-drop.md): only the new-task draft composer of the
    // target project takes them, through the same path as the attachment picker.
    if (!listenAddToChatEvents || typeof window === "undefined") return;
    const handle = (event: Event) => {
      if (!isPathsAddToChatEvent(event)) return;
      const composerKey = workspaceIdentity?.trim() || workspacePath;
      if (
        !composerAcceptsPaths(event.detail, {
          workspaceKey: composerKey,
          isNewTaskDraft: scopeId === V4_DRAFT_SCOPE_ROOT,
        })
      ) {
        return;
      }
      event.preventDefault();
      addAttachmentLocalPaths(event.detail.paths);
    };
    window.addEventListener(PATHS_ADD_TO_CHAT_EVENT, handle);
    return () => window.removeEventListener(PATHS_ADD_TO_CHAT_EVENT, handle);
  }, [addAttachmentLocalPaths, listenAddToChatEvents, scopeId, workspaceIdentity, workspacePath]);

  const removeAttachment = useCallback(
    (id: string) => {
      const current = readComposerAttachmentScope(scopeKey);
      const item = current.find((candidate) => candidate.id === id);
      if (!item) return;
      const key = `${scopeKey}\u0000${id}`;
      controllersRef.current.get(key)?.abort();
      controllersRef.current.delete(key);
      uploadQueueRef.current = uploadQueueRef.current.filter(
        (entry) => !(entry.scopeKey === scopeKey && entry.attachmentId === id),
      );
      const completeTimer = completeTimersRef.current.get(key);
      if (completeTimer !== undefined) window.clearTimeout(completeTimer);
      const retryTimer = retryTimersRef.current.get(key);
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      completeTimersRef.current.delete(key);
      retryTimersRef.current.delete(key);
      revokeChatComposerAttachment(item);
      const target = targetsRef.current.get(scopeKey);
      if (item.staged || item.uploadStatus === "uploading" || item.uploadStatus === "committing") {
        void target?.transferService.cancel(item.operationId).catch((error) => {
          logger.warn("[v4-composer-attachments] Could not remove the remote attachment", error);
        });
      }
      commitScope(scopeKey, (items) => items.filter((candidate) => candidate.id !== id));
      setAttachmentError(null);
    },
    [commitScope, scopeKey],
  );
  removeAttachmentRef.current = removeAttachment;

  const retryAttachment = useCallback(
    (id: string) => {
      const current = readComposerAttachmentScope(scopeKey).find(
        (candidate) => candidate.id === id,
      );
      if (!current || current.uploadStatus !== "failed") return;
      const target = targetsRef.current.get(scopeKey);
      void target?.transferService.cleanup(current.operationId).catch(() => {});
      updateItem(scopeKey, id, (item) => ({
        ...item,
        uploadStatus: target?.sessionId ? "queued" : "waitingSession",
        uploadProgress: 0,
        uploadError: undefined,
        uploadErrorKind: undefined,
        attachmentRef: undefined,
        autoRetryCount: 0,
        runtimeRebuildRetryCount: 0,
        staged: false,
        adopted: false,
        showComplete: false,
      }));
      if (target?.sessionId) enqueueUpload(scopeKey, id);
    },
    [enqueueUpload, scopeKey, updateItem],
  );

  const clearAttachments = useCallback(
    (attachmentIds?: readonly string[]) => {
      const ids = attachmentIds ? new Set(attachmentIds) : null;
      const current = readComposerAttachmentScope(scopeKey).filter(
        (item) => !ids || ids.has(item.id),
      );
      const target = targetsRef.current.get(scopeKey);
      for (const item of current) {
        const key = `${scopeKey}\u0000${item.id}`;
        controllersRef.current.get(key)?.abort();
        controllersRef.current.delete(key);
        const completeTimer = completeTimersRef.current.get(key);
        if (completeTimer !== undefined) window.clearTimeout(completeTimer);
        const retryTimer = retryTimersRef.current.get(key);
        if (retryTimer !== undefined) window.clearTimeout(retryTimer);
        completeTimersRef.current.delete(key);
        retryTimersRef.current.delete(key);
        revokeChatComposerAttachment(item);
        if (
          !item.adopted &&
          (item.staged || item.uploadStatus === "uploading" || item.uploadStatus === "committing")
        ) {
          void target?.transferService.cleanup(item.operationId).catch((error) => {
            logger.warn("[v4-composer-attachments] Could not remove an unsent attachment", error);
          });
        }
      }
      // When `ids` is omitted, clear the entire scope; otherwise remove only the acknowledged attachment IDs so newer attachments added while waiting are preserved.
      uploadQueueRef.current = uploadQueueRef.current.filter(
        (entry) => entry.scopeKey !== scopeKey || (ids !== null && !ids.has(entry.attachmentId)),
      );
      commitScope(scopeKey, (items) => (ids ? items.filter((item) => !ids.has(item.id)) : []));
      setAttachmentError(null);
    },
    [commitScope, scopeKey],
  );

  const detachReadyAttachments = useCallback((): ComposerAttachmentUploadItem[] => {
    const current = readComposerAttachmentScope(scopeKey);
    const ready = current.filter((item) => item.uploadStatus === "ready");
    const others = current.filter((item) => item.uploadStatus !== "ready").map((item) => item.id);
    if (others.length > 0) clearAttachments(others);
    const readyIds = new Set(ready.map((item) => item.id));
    commitScope(scopeKey, (items) => items.filter((item) => !readyIds.has(item.id)));
    return ready;
  }, [clearAttachments, commitScope, scopeKey]);

  const reattachAttachments = useCallback(
    (items: readonly ComposerAttachmentUploadItem[]) => {
      commitScope(scopeKey, (current) => {
        const ids = new Set(current.map((item) => item.id));
        return [...current, ...items.filter((item) => !ids.has(item.id))].slice(0, MAX_CHAT_ATTACHMENTS);
      });
    },
    [commitScope, scopeKey],
  );

  const restoreSessionOwnedAttachments = useCallback(
    (attachmentRefs: readonly AttachmentRef[]): boolean => {
      if (attachmentRefs.length === 0) return true;
      if (readComposerAttachmentScope(scopeKey).length > 0) return false;
      const restored: ComposerAttachmentUploadItem[] = attachmentRefs.map((attachmentRef) => {
        const id = nanoid();
        return {
          id,
          filename: attachmentRef.fileName,
          mimeType: attachmentRef.mime,
          sizeBytes: attachmentRef.bytes,
          referenceOwnership: "session",
          uploadStatus: "ready",
          uploadProgress: 100,
          attachmentRef: { ...attachmentRef },
          operationId: `session-owned-${id}`,
          autoRetryCount: 0,
          runtimeRebuildRetryCount: 0,
          staged: false,
          adopted: true,
          showComplete: false,
          localZeroCopy: false,
        };
      });
      // Queue AttachmentRefs are already owned by the session; restoring them directly as ready chips
      // avoids redundant upload/adopt calls and prevents runtime restarts from clearing them.
      commitScope(scopeKey, () => restored);
      setAttachmentError(null);
      return true;
    },
    [commitScope, scopeKey],
  );

  const addSessionOwnedAttachment = useCallback(
    (attachmentRef: AttachmentRef): boolean => {
      const current = readComposerAttachmentScope(scopeKey);
      if (current.some((item) => item.attachmentRef?.ref === attachmentRef.ref)) return true;
      if (current.length >= MAX_CHAT_ATTACHMENTS) return false;
      const id = nanoid();
      const item: ComposerAttachmentUploadItem = {
        id,
        filename: attachmentRef.fileName,
        mimeType: attachmentRef.mime,
        sizeBytes: attachmentRef.bytes,
        referenceOwnership: "session",
        uploadStatus: "ready",
        uploadProgress: 100,
        attachmentRef: { ...attachmentRef },
        operationId: `session-owned-${id}`,
        autoRetryCount: 0,
        runtimeRebuildRetryCount: 0,
        staged: false,
        adopted: true,
        showComplete: false,
        localZeroCopy: false,
      };
      commitScope(scopeKey, (items) => [...items, item]);
      setAttachmentError(null);
      return true;
    },
    [commitScope, scopeKey],
  );

  const prepareForSend = useCallback(async (): Promise<AttachmentRef[] | null> => {
    const current = readComposerAttachmentScope(scopeKey);
    if (current.some((item) => item.uploadStatus !== "ready" || !item.attachmentRef)) {
      return null;
    }
    return current.flatMap((item) => (item.attachmentRef ? [item.attachmentRef] : []));
  }, [scopeKey]);

  const adoptSentAttachments = useCallback(
    async (attachmentIds: readonly string[]): Promise<void> => {
      const ids = new Set(attachmentIds);
      // Only adopt attachments belonging to this submission so attachments added for the next message are not adopted prematurely.
      const current = readComposerAttachmentScope(scopeKey).filter((item) => ids.has(item.id));
      const target = targetsRef.current.get(scopeKey);
      for (const item of current) {
        if (item.staged && !item.adopted) {
          try {
            await target?.transferService.adopt(item.operationId);
          } catch (error) {
            // sendText already succeeded; do not fail or revert the composer if remote adoption fails.
            logger.warn("[v4-composer-attachments] Could not transfer the sent attachment to the task", error);
          }
          updateItem(scopeKey, item.id, (candidate) => ({
            ...candidate,
            adopted: true,
          }));
        }
      }
    },
    [scopeKey, updateItem],
  );

  return useMemo(
    () => ({
      attachments,
      attachmentError,
      attachmentPrivacyNotice,
      dismissAttachmentPrivacyNotice: () => setAttachmentPrivacyNotice(null),
      composerDragKind,
      hasAttachments: attachments.length > 0,
      hasUnreadyAttachments: attachments.some((item) => item.uploadStatus !== "ready"),
      isDraggingOverComposer,
      attachmentInputRef,
      folderInputRef,
      openAttachmentPicker,
      openFolderPicker,
      handleAttachmentInputChange,
      handleFolderInputChange,
      handlePaste,
      handleDragOverComposer,
      handleDragLeaveComposer,
      handleDropComposer,
      handleWhiteboardMentionSelected,
      addAttachmentFiles,
      addAttachmentLocalPaths,
      removeAttachment,
      retryAttachment,
      clearAttachments,
      restoreSessionOwnedAttachments,
      detachReadyAttachments,
      reattachAttachments,
      addSessionOwnedAttachment,
      prepareForSend,
      adoptSentAttachments,
      setAttachmentError,
    }),
    [
      addAttachmentFiles,
      addAttachmentLocalPaths,
      attachmentError,
      attachmentPrivacyNotice,
      adoptSentAttachments,
      attachments,
      composerDragKind,
      clearAttachments,
      restoreSessionOwnedAttachments,
      detachReadyAttachments,
      reattachAttachments,
      addSessionOwnedAttachment,
      handleAttachmentInputChange,
      handleDragLeaveComposer,
      handleDragOverComposer,
      handleDropComposer,
      handlePaste,
      handleWhiteboardMentionSelected,
      isDraggingOverComposer,
      openAttachmentPicker,
      prepareForSend,
      removeAttachment,
      retryAttachment,
    ],
  );
}
