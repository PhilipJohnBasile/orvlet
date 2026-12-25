// Copy and Regenerate menus of a finished assistant turn (specs/conversation-actions.md).
import { CheckIcon, CopyIcon, RefreshCwIcon } from "lucide-react";
import { memo, useCallback, useMemo, useState } from "react";
import type {
  ConversationRowTarget,
  TurnHeaderRow,
  V4ConversationFileRewindPreviewResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { ORVLET_AGENT_PROVIDER } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu.js";
import { toast } from "@/components/ui/toast.js";
import { ControlHintTooltip } from "@/ControlHintTooltip.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { decodeCustomModelValue } from "@/lib/orvletCustomModelValue.js";
import { buildRegistryModelSelectGroups } from "@/lib/modelSelectionGroups.js";
import { logger } from "@/logger.js";
import { formatAssistantCopyText, type AssistantCopyFormat } from "@/v4/assistantCopyFormats.js";
import { renderAssistantTextToPng } from "@/v4/assistantCopyImage.js";
import { buildCopyPickerParts, copyPayloadForPart } from "@/v4/assistantCopyPicker.js";
import { CopyPickerDialog } from "@/v4/CopyPickerDialog.js";
import { buildOrvletNewLink } from "@orvlet/shared";
import { useOptionalTabStore } from "@/store/TabStoreProvider.js";
import { writeCopyPayload } from "@/v4/copyPickerClipboard.js";
import { ConversationFileRewindDialog } from "@/v4/ConversationFileRewindDialog.js";
import { confirmFileRewind } from "@/v4/confirmFileRewind.js";
import type { ConversationRowRenderContext } from "@/v4/conversationRowContext.js";
import {
  resolveRegenerateFilePrompt,
  type ConversationRetryHandler,
  type RetryTurnOptions,
} from "@/v4/regenerateTurn.js";

const COPY_FORMATS: readonly AssistantCopyFormat[] = ["plain", "markdown", "quote", "image"];

async function writeAssistantCopy(text: string, format: AssistantCopyFormat): Promise<void> {
  if (!navigator.clipboard) throw new Error("Clipboard is unavailable");
  if (format === "image") {
    const blob = await renderAssistantTextToPng(text);
    await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
    return;
  }
  await navigator.clipboard.writeText(formatAssistantCopyText(text, format));
}

export const AssistantCopyMenu = memo(function AssistantCopyMenu({
  text,
  rowId,
}: {
  text: string;
  rowId: number;
}) {
  const { intl } = useOrvletIntl();
  const [copied, setCopied] = useState(false);
  const [pickerOpen, setPickerOpen] = useState(false);
  const label = intl.formatMessage({ id: "chat.message.copy" });
  // Row 1805: the whole reply with formatting, and a picker for one code block or quote.
  const copyRich = useCallback(() => {
    const whole = buildCopyPickerParts(text)[0];
    if (!whole) return;
    void writeCopyPayload(copyPayloadForPart(whole, "rich")).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      },
      () => toast(intl.formatMessage({ id: "chat.message.copyFailed" }), { variant: "warning" }),
    );
  }, [intl, text]);
  const handleCopy = useCallback(
    (format: AssistantCopyFormat) => {
      if (!text) return;
      void writeAssistantCopy(text, format).then(
        () => {
          setCopied(true);
          window.setTimeout(() => setCopied(false), 1200);
        },
        (error: unknown) => {
          logger.warn("[AssistantCopyMenu] copy failed", {
            format,
            error: error instanceof Error ? error.message : String(error),
          });
          toast(intl.formatMessage({ id: "chat.message.copyFailed" }), { variant: "warning" });
        },
      );
    },
    [intl, text],
  );
  const activeWorkspacePath = useOptionalTabStore((state) => state.activeWorkspacePath);
  const copyDraftLink = useCallback(() => {
    const workspace = activeWorkspacePath ?? undefined;
    const link = buildOrvletNewLink({ prompt: text, ...(workspace ? { workspace } : {}) });
    void navigator.clipboard.writeText(link).then(
      () => toast(intl.formatMessage({ id: "chat.message.draftLinkCopied" })),
      () => toast(intl.formatMessage({ id: "chat.message.copyFailed" }), { variant: "warning" }),
    );
  }, [activeWorkspacePath, intl, text]);
  return (
    <>
    <DropdownMenu>
      <ControlHintTooltip title={label} side="bottom">
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={label}
            disabled={text.length === 0}
            data-testid={`v4-copy-${rowId}`}
            className="@4xl/conversation:w-auto @4xl/conversation:gap-1 @4xl/conversation:px-1.5"
          >
            {copied ? (
              <CheckIcon className="size-3.5 text-success" />
            ) : (
              <CopyIcon className="size-3.5" />
            )}
            <span aria-hidden className="hidden text-ui-sm text-foreground-subtle @4xl/conversation:inline">{label}</span>
          </Button>
        </DropdownMenuTrigger>
      </ControlHintTooltip>
      <DropdownMenuContent align="start" side="bottom" collisionPadding={8}>
        {COPY_FORMATS.map((format) => (
          <DropdownMenuItem
            key={format}
            data-testid={`v4-copy-${rowId}-${format}`}
            onSelect={() => handleCopy(format)}
          >
            {intl.formatMessage({ id: `chat.message.copyAs.${format}` })}
          </DropdownMenuItem>
        ))}
        <DropdownMenuItem data-testid={`v4-copy-${rowId}-rich`} onSelect={copyRich}>
          {intl.formatMessage({ id: "chat.message.copyAs.rich" })}
        </DropdownMenuItem>
        <DropdownMenuItem data-testid={`v4-copy-${rowId}-draft-link`} onSelect={copyDraftLink}>
          {intl.formatMessage({ id: "chat.message.copyAs.draftLink" })}
        </DropdownMenuItem>
        <DropdownMenuItem data-testid={`v4-copy-${rowId}-pick`} onSelect={() => setPickerOpen(true)}>
          {intl.formatMessage({ id: "chat.message.copyAs.pick" })}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
    {pickerOpen ? <CopyPickerDialog text={text} open onOpenChange={setPickerOpen} /> : null}
    </>
  );
});

type RegenerateStep =
  | { kind: "closed" }
  | { kind: "askFiles"; options: RetryTurnOptions; files: number; canUndo: boolean }
  | {
      kind: "preview";
      options: RetryTurnOptions;
      preview: V4ConversationFileRewindPreviewResult | null;
      loading: boolean;
      applying: boolean;
      error: string | null;
    };

export const AssistantRegenerateMenu = memo(function AssistantRegenerateMenu({
  target,
  header,
  context,
  onRetry,
}: {
  target: ConversationRowTarget;
  header?: TurnHeaderRow;
  context?: ConversationRowRenderContext;
  onRetry: ConversationRetryHandler;
}) {
  const { intl } = useOrvletIntl();
  const [step, setStep] = useState<RegenerateStep>({ kind: "closed" });
  const label = intl.formatMessage({ id: "chat.message.regenerate" });
  const modelGroups = useMemo(
    () =>
      context?.modelSelectionView
        ? buildRegistryModelSelectGroups(ORVLET_AGENT_PROVIDER, context.modelSelectionView)
        : [],
    [context?.modelSelectionView],
  );
  const headerTarget = useMemo<ConversationRowTarget | null>(
    () => (header?.entityId ? { rowId: header.rowId, entityId: header.entityId } : null),
    [header?.entityId, header?.rowId],
  );
  const hostCanRewind = Boolean(
    context?.previewFileRewind && context.applyFileRewind && headerTarget,
  );

  const runRetry = useCallback(
    (options: RetryTurnOptions) => {
      setStep({ kind: "closed" });
      void Promise.resolve(onRetry(target, options)).catch((error: unknown) => {
        logger.warn("[AssistantRegenerateMenu] regenerate failed", {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    },
    [onRetry, target],
  );

  const startRegenerate = useCallback(
    (options: RetryTurnOptions) => {
      const prompt = resolveRegenerateFilePrompt(header, hostCanRewind);
      if (prompt.kind === "none") {
        runRetry(options);
        return;
      }
      setStep({ kind: "askFiles", options, files: prompt.files, canUndo: prompt.canUndo });
    },
    [header, hostCanRewind, runRetry],
  );

  const openUndoPreview = useCallback(
    (options: RetryTurnOptions) => {
      if (!context?.previewFileRewind || !headerTarget) return;
      setStep({
        kind: "preview",
        options,
        preview: null,
        loading: true,
        applying: false,
        error: null,
      });
      void context.previewFileRewind(headerTarget).then(
        (preview) =>
          setStep((current) =>
            current.kind === "preview" ? { ...current, preview, loading: false } : current,
          ),
        () =>
          setStep((current) =>
            current.kind === "preview"
              ? {
                  ...current,
                  loading: false,
                  error: intl.formatMessage({ id: "chat.changeSummary.rewindDialog.error" }),
                }
              : current,
          ),
      );
    },
    [context, headerTarget, intl],
  );

  const applyUndoThenRetry = useCallback(async () => {
    if (step.kind !== "preview" || !step.preview?.canApply || step.applying) return;
    if (!context?.applyFileRewind || !headerTarget) return;
    setStep({ ...step, applying: true, error: null });
    const outcome = await confirmFileRewind(context.applyFileRewind, headerTarget, {
      blocked: intl.formatMessage({ id: "chat.changeSummary.rewindDialog.retryBlocked" }),
      unconfirmed: intl.formatMessage({ id: "chat.changeSummary.rewindDialog.unconfirmed" }),
    });
    if (outcome.applied) {
      runRetry({ ...step.options, followsFileRewind: true });
      return;
    }
    setStep((current) =>
      current.kind === "preview" && current.applying
        ? { ...current, applying: false, preview: outcome.preview, error: outcome.error }
        : current,
    );
  }, [context, headerTarget, intl, runRetry, step]);

  const close = useCallback(() => setStep({ kind: "closed" }), []);

  return (
    <>
      <DropdownMenu>
        <ControlHintTooltip title={label} side="bottom">
          <DropdownMenuTrigger asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={label}
              data-testid={`v4-regenerate-${target.rowId}`}
              className="@4xl/conversation:w-auto @4xl/conversation:gap-1 @4xl/conversation:px-1.5"
            >
              <RefreshCwIcon className="size-3.5" />
              <span aria-hidden className="hidden text-ui-sm text-foreground-subtle @4xl/conversation:inline">{label}</span>
            </Button>
          </DropdownMenuTrigger>
        </ControlHintTooltip>
        <DropdownMenuContent align="start" side="bottom" collisionPadding={8}>
          <DropdownMenuItem
            data-testid={`v4-regenerate-${target.rowId}-same`}
            onSelect={() => startRegenerate({})}
          >
            {label}
          </DropdownMenuItem>
          {modelGroups.some((group) => group.items.length > 0) ? (
            <DropdownMenuSub>
              <DropdownMenuSubTrigger data-testid={`v4-regenerate-${target.rowId}-with`}>
                {intl.formatMessage({ id: "chat.message.regenerateWith" })}
              </DropdownMenuSubTrigger>
              <DropdownMenuSubContent
                collisionPadding={8}
                className="max-h-[min(18rem,var(--radix-dropdown-menu-content-available-height))] overflow-y-auto"
              >
                {modelGroups.map((group, index) => (
                  <div key={group.key}>
                    {index > 0 ? <DropdownMenuSeparator /> : null}
                    <DropdownMenuLabel className="text-ui-sm text-foreground-subtlest">
                      {group.label}
                    </DropdownMenuLabel>
                    {group.items.map((item) => (
                      <DropdownMenuItem
                        key={item.key}
                        onSelect={() => {
                          const decoded = decodeCustomModelValue(item.value);
                          if (!decoded?.providerId || !decoded.modelName) return;
                          startRegenerate({
                            model: { provider: decoded.providerId, model: decoded.modelName },
                          });
                        }}
                      >
                        {item.name}
                      </DropdownMenuItem>
                    ))}
                  </div>
                ))}
              </DropdownMenuSubContent>
            </DropdownMenuSub>
          ) : null}
        </DropdownMenuContent>
      </DropdownMenu>
      <Dialog open={step.kind === "askFiles"} onOpenChange={(open) => (open ? null : close())}>
        <DialogContent className="max-w-md" data-testid="v4-regenerate-files-dialog">
          <DialogHeader>
            <DialogTitle>{intl.formatMessage({ id: "chat.regenerate.files.title" })}</DialogTitle>
            <DialogDescription>
              {intl.formatMessage(
                {
                  id:
                    step.kind === "askFiles" && step.files === 1
                      ? "chat.regenerate.files.description.one"
                      : "chat.regenerate.files.description.other",
                },
                { count: String(step.kind === "askFiles" ? step.files : 0) },
              )}
            </DialogDescription>
          </DialogHeader>
          {step.kind === "askFiles" && !step.canUndo ? (
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "chat.regenerate.files.cannotUndo" })}
            </p>
          ) : null}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={close}>
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
            {step.kind === "askFiles" && step.canUndo ? (
              <Button
                type="button"
                variant="outline"
                data-testid="v4-regenerate-undo-files"
                onClick={() => openUndoPreview(step.options)}
              >
                {intl.formatMessage({ id: "chat.regenerate.files.undo" })}
              </Button>
            ) : null}
            <Button
              type="button"
              data-testid="v4-regenerate-keep-files"
              onClick={() => (step.kind === "askFiles" ? runRetry(step.options) : undefined)}
            >
              {intl.formatMessage({ id: "chat.regenerate.files.keep" })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <ConversationFileRewindDialog
        open={step.kind === "preview"}
        onOpenChange={(open) => (open ? null : close())}
        preview={step.kind === "preview" ? step.preview : null}
        previewLoading={step.kind === "preview" && step.loading}
        applying={step.kind === "preview" && step.applying}
        error={step.kind === "preview" ? step.error : null}
        onApply={applyUndoThenRetry}
      />
    </>
  );
});
