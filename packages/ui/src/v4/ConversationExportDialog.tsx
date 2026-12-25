/* oxlint-disable eslint(max-lines) -- export dialog wiring lives together until the next split */
/**
 * Copy as Markdown / Export… for the task shown in a session pane (specs/conversation-export.md).
 * Rows are read from the pane's projection store (full history, read-only), redacted by
 * `buildConversationExport`, then copied or saved through `IPlatformService.saveFile`. The Task
 * bundle format (specs/task-bundles.md) is built by `buildTaskBundleFromRows`; every format shows the
 * redaction count and a preview of exactly what Save writes.
 */
import { useOptionalServices } from "@/hooks/useServices.js";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import type { IPlatformService, SessionDebugSnapshot } from "@orvlet/shared";
import { TID_CONVERSATION_EXPORT_DIALOG, TID_CONVERSATION_EXPORT_SAVE } from "@orvlet/shared";
import type { TaskBundleSettings } from "@orvlet/shared/task-bundle";
import { Button } from "@/components/ui/button.js";
import { Checkbox } from "@/components/ui/checkbox.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { ConversationExportFormatPicker } from "@/v4/ConversationExportFormatPicker.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  buildConversationExport,
  conversationExportFileName,
  countExportRedactions,
} from "@/lib/conversationExport.js";
import { buildSignedTaskBundleFromRows, type BuiltExportPreview, type ExportFormat } from "@/lib/taskBundleExport.js";
import { buildTaskRunTraceExport, taskRunTraceCoverageText } from "@/lib/taskRunTraceExport.js";
import { logger } from "@/logger.js";
import type { ConversationProjectionStore } from "@/v4/conversationProjectionStore.js";
import {
  addConversationExportListener,
} from "@/v4/conversationExportRequests.js";

export { requestConversationExportOrExplain } from "@/v4/conversationExportRequests.js";

const EXPORT_PREVIEW_MAX_CHARS = 20_000;


export function useConversationExport({
  sessionId,
  store,
  title,
  platform,
  settings,
  workspaceRoot,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  rawLogPath,
}: {
  sessionId: string | null;
  store: ConversationProjectionStore | null;
  title: string;
  platform: Pick<IPlatformService, "saveFile"> | null;
  /** Informational settings recorded in a task bundle (specs/task-bundles.md). */
  settings?: TaskBundleSettings;
  /** File paths inside it are stored relative to it in a task bundle. */
  workspaceRoot?: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  /** Raw log path shown in Markdown when the host knows it (specs/conversation-export.md). */
  rawLogPath?: string;
}): ReactNode {
  const { intl } = useOrvletIntl();
  const services = useOptionalServices();
  const ownerSigner = services?.orvletAgentService;
  const [open, setOpen] = useState(false);
  const [format, setFormat] = useState<ExportFormat>("markdown");
  const [includeDiffs, setIncludeDiffs] = useState(false);
  const [busy, setBusy] = useState(false);
  const saveOperationRef = useRef<symbol | null>(null);
  const [preview, setPreview] = useState<BuiltExportPreview | null>(null);
  const exportTitle = title.trim() || intl.formatMessage({ id: "conversationExport.untitled" });
  const normalizedWorkspaceIdentity = workspaceIdentity?.trim() || undefined;
  const ownerKey = JSON.stringify([normalizedWorkspaceIdentity || workspacePath, remoteSessionId ?? null, sessionId]);
  const ownerRef = useRef({ key: ownerKey, store, signer: ownerSigner });
  ownerRef.current = { key: ownerKey, store, signer: ownerSigner };
  const isCurrentOwner = useCallback(
    (key: string, ownerStore: ConversationProjectionStore | null, signer: BuiltExportPreview["ownerSigner"]) =>
      ownerRef.current.key === key && ownerRef.current.store === ownerStore && ownerRef.current.signer === signer,
    [],
  );

  const build = useCallback(
    async (nextFormat: ExportFormat, diffs: boolean, rawLogOverride?: string): Promise<BuiltExportPreview | null> => {
      const readStore = store;
      const readOwnerKey = ownerKey;
      const readSigner = ownerSigner;
      const rows = await readStore?.readAllRowsForExport();
      if (!isCurrentOwner(readOwnerKey, readStore, readSigner)) return null;
      if (!rows) {
        toast(intl.formatMessage({ id: "conversationExport.notReady" }));
        return null;
      }
      if (nextFormat === "otlp-json") {
        let debug: SessionDebugSnapshot | null = null;
        if (services?.orvletAgentService && sessionId) {
          try {
            debug = await services.orvletAgentService.readSessionDebug({
              workspacePath,
              ...(normalizedWorkspaceIdentity
                ? { workspaceIdentity: normalizedWorkspaceIdentity }
                : {}),
              sessionId,
            });
          } catch {
            // Request timing is transient. The trace marks its coverage unknown when it is unavailable.
          }
        }
        if (!isCurrentOwner(readOwnerKey, readStore, readSigner)) return null;
        const trace = buildTaskRunTraceExport({ rows, debug });
        return {
          text: trace.text,
          fileName: trace.fileName,
          redactions: trace.redactions,
          coverageText: taskRunTraceCoverageText(trace.coverage),
          format: nextFormat,
          includeDiffs: diffs,
          ownerKey: readOwnerKey,
          ownerStore: readStore,
          ownerSigner: readSigner,
        };
      }
      let text: string;
      let fileName: string;
      if (nextFormat === "bundle") {
        const signed = await buildSignedTaskBundleFromRows(rows, {
          title: exportTitle,
          exportedAt: new Date(),
          settings,
          workspaceRoot,
          workspacePath,
          workspaceIdentity: normalizedWorkspaceIdentity,
          sessionId,
          remoteSessionId,
          service: services?.orvletAgentService,
          isCurrent: () => isCurrentOwner(readOwnerKey, readStore, readSigner),
        });
        if (signed === null) return null;
        text = signed;
        fileName = conversationExportFileName(exportTitle, nextFormat, new Date());
      } else {
        text = buildConversationExport(rows, {
          format: nextFormat,
          includeDiffs: diffs,
          title: exportTitle,
          exportedAt: new Date(),
          ...((rawLogOverride ?? rawLogPath) ? { rawLogPath: (rawLogOverride ?? rawLogPath) as string } : {}),
        });
        fileName = conversationExportFileName(exportTitle, nextFormat, new Date());
      }
      return {
        text,
        fileName,
        redactions: countExportRedactions(text),
        format: nextFormat,
        includeDiffs: diffs,
        ownerKey: readOwnerKey,
        ownerStore: readStore,
        ownerSigner: readSigner,
      };
    },
    [
      exportTitle,
      rawLogPath,
      intl,
      isCurrentOwner,
      normalizedWorkspaceIdentity,
      remoteSessionId,
      ownerKey,
      ownerSigner,
      services,
      sessionId,
      settings,
      store,
      workspacePath,
      workspaceRoot,
    ],
  );
  const buildRef = useRef(build);
  buildRef.current = build;

  const previewReady =
    preview?.format === format &&
    preview.includeDiffs === includeDiffs &&
    preview.ownerKey === ownerKey &&
    preview.ownerStore === store && preview.ownerSigner === ownerSigner;

  useEffect(() => {
    saveOperationRef.current = null;
    setBusy(false);
    setOpen(false);
    setPreview(null);
    setFormat("markdown");
    setIncludeDiffs(false);
    return () => { saveOperationRef.current = null; };
  }, [ownerKey, store]);

  useEffect(() => {
    saveOperationRef.current = null;
    setBusy(false);
    setPreview(null);
  }, [ownerSigner]);

  const encryptedStorageService = services?.encryptedStorageService ?? null;
  const [storageEncrypted, setStorageEncrypted] = useState(false);
  useEffect(() => {
    if (!open || !encryptedStorageService) return;
    let disposed = false;
    void encryptedStorageService
      .getStatus()
      .then((status) => {
        if (!disposed) setStorageEncrypted(status.mode === "encrypted");
      })
      .catch(() => undefined);
    return () => {
      disposed = true;
    };
  }, [encryptedStorageService, open]);

  const copyMarkdown = useCallback(async () => {
    try {
      // The Markdown names a redacted raw transcript written for this copy (row 2440); remote tasks and hosts that
      // cannot write one leave the line out.
      let rawLog: string | undefined;
      const exporter = services?.orvletAgentService;
      if (sessionId && !remoteSessionId && exporter?.exportSessionTranscript) {
        try {
          rawLog = (await exporter.exportSessionTranscript({
            workspacePath,
            ...(normalizedWorkspaceIdentity ? { workspaceIdentity: normalizedWorkspaceIdentity } : {}),
            sessionId,
          })).path;
        } catch (error) {
          logger.warn("[conversation-export] raw transcript not written", { error });
        }
      }
      const text = await build("markdown", false, rawLog);
      if (text === null || !isCurrentOwner(text.ownerKey, text.ownerStore, text.ownerSigner)) return;
      await navigator.clipboard.writeText(text.text);
      toast(intl.formatMessage({ id: "conversationExport.copied" }));
    } catch (error) {
      logger.warn("[conversation-export] copy failed", { error });
      toast(intl.formatMessage({ id: "conversationExport.failed" }));
    }
  }, [build, intl, isCurrentOwner, normalizedWorkspaceIdentity, remoteSessionId, services, sessionId, workspacePath]);

  // The preview is exactly what Save writes (redacted), rebuilt when the format or diffs change.
  useEffect(() => {
    if (!open) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    // The owning agent rebuilds its canonical projection before it checks a receipt digest. A preview
    // read just before that can be stale; the documented answer is a fresh preview, not a silent
    // unsigned export. Retry twice, bounded, so the next read sees the rebuilt rows.
    const buildFresh = async (attemptsLeft: number): Promise<BuiltExportPreview | null> => {
      try {
        return await buildRef.current(format, includeDiffs);
      } catch (error) {
        const stale = error instanceof Error && /transcript and diff do not match the saved task/u.test(error.message);
        if (!stale || attemptsLeft <= 0) throw error;
        await new Promise((done) => setTimeout(done, 300));
        return cancelled ? null : buildFresh(attemptsLeft - 1);
      }
    };
    void buildFresh(2)
      .then((built) => {
        if (cancelled || built === null || !isCurrentOwner(built.ownerKey, built.ownerStore, built.ownerSigner))
          return;
        setPreview(built);
      })
      .catch((error: unknown) => {
        logger.warn("[conversation-export] preview failed", { error });
      });
    return () => {
      cancelled = true;
    };
  }, [format, includeDiffs, isCurrentOwner, open, ownerKey, ownerSigner]);

  useEffect(() => {
    if (!sessionId) return;
    return addConversationExportListener(sessionId, (action) => {
      if (action === "copyMarkdown") void copyMarkdown();
      else setOpen(true);
    });
  }, [sessionId, copyMarkdown]);

  const save = async () => {
    if (!platform?.saveFile) {
      toast(intl.formatMessage({ id: "conversationExport.saveUnavailable" }));
      return;
    }
    if (!previewReady || !preview || !isCurrentOwner(preview.ownerKey, preview.ownerStore, preview.ownerSigner)) return;
    if (saveOperationRef.current !== null) return;
    const operation = Symbol("conversation-export-save");
    saveOperationRef.current = operation;
    const isCurrentSave = () =>
      saveOperationRef.current === operation &&
      isCurrentOwner(preview.ownerKey, preview.ownerStore, preview.ownerSigner);
    setBusy(true);
    try {
      const data = new TextEncoder().encode(preview.text);
      const result = await platform.saveFile({
        data: data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer,
        suggestedName: preview.fileName,
      });
      if (!isCurrentSave() || result.canceled) return;
      if (!result.success) throw new Error(result.error ?? "save failed");
      toast(intl.formatMessage({ id: "conversationExport.saved" }));
      setOpen(false);
    } catch (error) {
      if (!isCurrentSave()) return;
      logger.warn("[conversation-export] save failed", { error });
      toast(intl.formatMessage({ id: "conversationExport.failed" }));
    } finally {
      if (isCurrentSave()) {
        saveOperationRef.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => (busy ? undefined : setOpen(next))}>
      <DialogContent data-testid={TID_CONVERSATION_EXPORT_DIALOG} className="sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>{intl.formatMessage({ id: "conversationExport.title" })}</DialogTitle>
          <DialogDescription>
            {intl.formatMessage({ id: "conversationExport.description" })}
          </DialogDescription>
          {/* specs/encrypted-storage.md "Backups and exports": say that the export is plaintext. */}
          {storageEncrypted ? (
            <p
              className="text-ui-caption text-warning"
              data-testid="conversation-export-not-encrypted"
            >
              {intl.formatMessage({ id: "conversationExport.notEncrypted" })}
            </p>
          ) : null}
        </DialogHeader>
        <div className="space-y-3">
          <ConversationExportFormatPicker format={format} onChange={setFormat} />
          {format === "bundle" || format === "otlp-json" ? (
            <p
              className="text-ui-base text-foreground-subtle"
              data-testid={
                format === "bundle"
                  ? "conversation-export-bundle-preview"
                  : "conversation-export-trace-description"
              }
            >
              {intl.formatMessage({
                id:
                  format === "bundle"
                    ? "conversationExport.bundle.description"
                    : "conversationExport.trace.description",
              })}
            </p>
          ) : (
            <>
              {format === "snapshot" ? (
                <p className="text-ui-base text-foreground-subtle" data-testid="conversation-export-snapshot-description">
                  {intl.formatMessage({ id: "conversationExport.snapshot.description" })}
                </p>
              ) : null}
            <label className="flex items-center gap-2 text-ui-base text-foreground">
              <Checkbox
                checked={includeDiffs}
                onCheckedChange={(checked) => setIncludeDiffs(checked === true)}
              />
              {intl.formatMessage({ id: "conversationExport.includeDiffs" })}
            </label>
            </>
          )}
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 text-ui-sm text-foreground-subtle">
              <span>{intl.formatMessage({ id: "conversationExport.preview" })}</span>
              {previewReady && preview ? (
                <span data-testid="conversation-export-redactions">
                  {intl.formatMessage(
                    {
                      id:
                        preview.redactions === 0
                          ? "conversationExport.redactionNone"
                          : preview.redactions === 1
                            ? "conversationExport.redactionOne"
                            : "conversationExport.redactionMany",
                    },
                    { count: preview.redactions },
                  )}
                </span>
              ) : null}
            </div>
            <pre
              data-testid="conversation-export-preview"
              aria-label={intl.formatMessage({ id: "conversationExport.preview" })}
              className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-card p-2 font-mono text-ui-sm text-foreground"
            >
              {previewReady && preview
                ? // A read-only snapshot is previewed in full: it is reviewed before it is shared.
                  format !== "snapshot" && preview.text.length > EXPORT_PREVIEW_MAX_CHARS
                  ? `${preview.text.slice(0, EXPORT_PREVIEW_MAX_CHARS)}\n…`
                  : preview.text
                : intl.formatMessage({ id: "conversationExport.previewLoading" })}
            </pre>
            {previewReady && preview?.coverageText ? (
              <p
                className="text-ui-sm text-foreground-subtle"
                data-testid="conversation-export-trace-coverage"
              >
                {preview.coverageText}
              </p>
            ) : null}
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "conversationExport.localOnly" })}
            </p>
          </div>
        </div>
        <DialogFooter>
          <Button type="button" variant="outline" disabled={busy} onClick={() => setOpen(false)}>
            {intl.formatMessage({ id: "common.cancel" })}
          </Button>
          <Button
            type="button"
            data-testid={TID_CONVERSATION_EXPORT_SAVE}
            disabled={busy || !previewReady}
            onClick={() => void save()}
          >
            {intl.formatMessage({ id: "conversationExport.save" })}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
