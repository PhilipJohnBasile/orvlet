// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
import { useCallback, useState, type KeyboardEvent } from "react";
import {
  applyComposerInput,
  reclaimComposerOnEscape,
  serializeChatTable,
  type ChatTableFormat,
  type ComposerAttachment,
  type ComposerDraft,
  type ComposerReclaimState,
  type ReclaimEscapeResult,
} from "@orvlet/shared/workbench/composer-reclaim-and-scoping";
import { cn } from "../components/lib/utils.js";
import { Badge } from "../components/ui/badge.js";
import { Button } from "../components/ui/button.js";
import { Card, CardContent, CardHeader, CardTitle } from "../components/ui/card.js";

export interface StructuredChatTableData {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
  readonly caption?: string;
}

export interface ComposerReclaimAndTableCopyControlsProps {
  readonly reclaimState: ComposerReclaimState;
  readonly onReclaimResult?: (result: ReclaimEscapeResult) => void;
  readonly onDraftChange?: (draft: ComposerDraft) => void;
  readonly onRemoveAttachment?: (attachmentId: string) => void;
  readonly plainTextMode: boolean;
  readonly onPlainTextModeChange: (plainText: boolean) => void;
  readonly tableData?: StructuredChatTableData | null;
  readonly onCopyTable?: (payload: {
    readonly format: ChatTableFormat;
    readonly text: string;
  }) => void | Promise<void>;
  readonly className?: string;
}

const WRAP_KEYS = new Set(["*", "_", "`", "~"]);

const COPY_FORMATS: readonly { readonly format: ChatTableFormat; readonly label: string }[] = [
  { format: "tsv", label: "Copy TSV" },
  { format: "csv", label: "Copy CSV" },
  { format: "markdown", label: "Copy Markdown" },
];

function formatBytesCompact(sizeBytes?: number): string | null {
  if (sizeBytes === undefined || !Number.isFinite(sizeBytes) || sizeBytes < 0) return null;
  if (sizeBytes < 1024) return `${Math.round(sizeBytes)} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KiB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function describeReclaimOutcome(result: ReclaimEscapeResult): string {
  if (result.reclaimed) {
    const count = result.state.draft.attachments.length;
    const attachmentNote = count > 0 ? ` with ${count} attachment${count === 1 ? "" : "s"}` : "";
    return `Reclaimed turn ${result.reclaimedTurnId} into composer${attachmentNote}.`;
  }
  if (result.reason === "assistant_already_started") {
    return "Assistant activity already started; Esc requested stop without overwriting composer.";
  }
  if (result.reason === "unsaved_composer_edits") {
    return "Preserved unsaved composer edits; clear the draft to reclaim the pending turn.";
  }
  return "No pending turn available to reclaim.";
}

function AttachmentPill({
  attachment,
  onRemove,
}: {
  readonly attachment: ComposerAttachment;
  readonly onRemove?: (id: string) => void;
}) {
  const sizeLabel = formatBytesCompact(attachment.sizeBytes);
  return (
    <span
      data-testid={`composer-attachment-pill-${attachment.id}`}
      data-attachment-kind={attachment.kind}
      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-surface px-2.5 py-0.5 text-ui-xs text-foreground"
    >
      <Badge variant="secondary" className="h-4 px-1.5 text-ui-xs">
        {attachment.kind === "image" ? "Image" : "File"}
      </Badge>
      <span className="truncate font-mono">{attachment.name}</span>
      {sizeLabel ? (
        <span className="font-mono text-foreground-subtlest tabular-nums">{sizeLabel}</span>
      ) : null}
      {onRemove ? (
        <button
          type="button"
          aria-label={`Remove attachment ${attachment.name}`}
          data-testid={`composer-attachment-remove-${attachment.id}`}
          onClick={() => onRemove(attachment.id)}
          className="rounded-full px-1 text-ui-xs text-foreground-subtle hover:bg-hover hover:text-foreground"
        >
          ×
        </button>
      ) : null}
    </span>
  );
}

export function ComposerReclaimAndTableCopyControls({
  reclaimState,
  onReclaimResult,
  onDraftChange,
  onRemoveAttachment,
  plainTextMode,
  onPlainTextModeChange,
  tableData,
  onCopyTable,
  className,
}: ComposerReclaimAndTableCopyControlsProps) {
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [copiedFormat, setCopiedFormat] = useState<ChatTableFormat | null>(null);

  const pending = reclaimState.pending;
  const draft = reclaimState.draft;
  const hasUnsavedDraft = draft.text.length > 0 || draft.attachments.length > 0;
  const assistantStarted = Boolean(pending && (pending.hasAssistantTokens || pending.hasToolCalls));
  const canReclaim = Boolean(pending && !assistantStarted && !hasUnsavedDraft);

  const triggerReclaim = useCallback(() => {
    const result = reclaimComposerOnEscape(reclaimState);
    setStatusMessage(describeReclaimOutcome(result));
    onReclaimResult?.(result);
  }, [reclaimState, onReclaimResult]);

  const handleContainerKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "Escape") return;
    event.preventDefault();
    triggerReclaim();
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      triggerReclaim();
      return;
    }
    if (!onDraftChange) return;
    const isWrapKey = WRAP_KEYS.has(event.key);
    const isEnter = event.key === "Enter" && !event.shiftKey && !event.metaKey && !event.ctrlKey;
    if (!isWrapKey && !isEnter) return;

    const target = event.currentTarget;
    const selectionStart = target.selectionStart ?? draft.text.length;
    const selectionEnd = target.selectionEnd ?? draft.text.length;
    if (isWrapKey && selectionStart === selectionEnd) return;

    const nextBuffer = applyComposerInput(
      {
        text: draft.text,
        selectionStart,
        selectionEnd,
        mode: plainTextMode ? "plain_text" : "markdown",
      },
      isEnter ? "\n" : event.key,
    );
    if (nextBuffer.text !== draft.text) {
      event.preventDefault();
      onDraftChange({ ...draft, text: nextBuffer.text });
    }
  };

  const handleCopyTable = async (format: ChatTableFormat) => {
    if (!tableData) return;
    const serialized = serializeChatTable(tableData.headers, tableData.rows, format);
    if (onCopyTable) {
      await onCopyTable({ format, text: serialized });
    } else if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(serialized);
    }
    setCopiedFormat(format);
    const label = format === "tsv" ? "TSV" : format === "csv" ? "CSV" : "Markdown";
    setStatusMessage(`Copied chat table as ${label}.`);
  };

  const hasTable =
    Boolean(tableData) &&
    ((tableData?.headers.length ?? 0) > 0 || (tableData?.rows.some((row) => row.length > 0) ?? false));

  return (
    <Card
      size="sm"
      role="region"
      aria-label="Composer reclaim, plain-text mode, and table copy controls"
      data-testid="composer-reclaim-table-controls"
      onKeyDown={handleContainerKeyDown}
      className={cn("min-w-0", className)}
    >
      <CardHeader className="border-b border-border">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CardTitle>Composer controls</CardTitle>
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant={plainTextMode ? "selected" : "outline"}
              aria-pressed={plainTextMode}
              aria-label="Plain-text composer mode"
              data-testid="plain-text-mode-toggle"
              onClick={() => onPlainTextModeChange(!plainTextMode)}
            >
              <span>Plain-text mode</span>
              <span className="font-mono text-ui-xs">
                {plainTextMode ? "On" : "Off"}
              </span>
            </Button>
          </div>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-3">
        {pending ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="composer-reclaim-banner"
            data-reclaimable={String(canReclaim)}
            className={cn(
              "flex flex-wrap items-center justify-between gap-2 rounded-lg border px-3 py-2 text-ui-sm",
              canReclaim
                ? "border-brand/40 bg-accent text-foreground"
                : "border-warning/40 bg-warning/10 text-foreground",
            )}
          >
            <div className="min-w-0">
              {canReclaim ? (
                <span>
                  Turn <span className="font-mono">{pending.turnId}</span> is pending (
                  {pending.draft.attachments.length} attachment
                  {pending.draft.attachments.length === 1 ? "" : "s"}). Press{" "}
                  <kbd className="rounded-sm border border-border bg-card px-1 font-mono text-ui-xs">Esc</kbd>{" "}
                  to reclaim into composer.
                </span>
              ) : assistantStarted ? (
                <span>
                  Assistant activity started on <span className="font-mono">{pending.turnId}</span> — Esc stops
                  generation without overwriting your draft.
                </span>
              ) : (
                <span>
                  Unsaved composer edits are preserved — clear the draft before reclaiming{" "}
                  <span className="font-mono">{pending.turnId}</span>.
                </span>
              )}
            </div>
            <Button
              type="button"
              size="xs"
              variant={canReclaim ? "default" : "outline"}
              disabled={!canReclaim}
              data-testid="composer-reclaim-button"
              onClick={triggerReclaim}
            >
              Reclaim (Esc)
            </Button>
          </div>
        ) : null}

        <div className="flex flex-col gap-2">
          {draft.attachments.length > 0 ? (
            <div
              role="list"
              aria-label="Composer attachments"
              data-testid="composer-attachment-pills"
              className="flex flex-wrap gap-1.5"
            >
              {draft.attachments.map((attachment) => (
                <div key={attachment.id} role="listitem">
                  <AttachmentPill attachment={attachment} onRemove={onRemoveAttachment} />
                </div>
              ))}
            </div>
          ) : null}

          <label className="flex flex-col gap-1 text-ui-sm text-foreground-subtle">
            <span>Message draft ({plainTextMode ? "Plain text" : "Markdown"})</span>
            <textarea
              rows={3}
              aria-label="Composer message draft"
              data-testid="composer-draft-textarea"
              value={draft.text}
              onKeyDown={handleTextareaKeyDown}
              onChange={(event) => {
                if (!onDraftChange) return;
                const value = plainTextMode
                  ? applyComposerInput(
                      { text: "", selectionStart: 0, selectionEnd: 0, mode: "plain_text" },
                      event.target.value,
                    ).text
                  : event.target.value;
                onDraftChange({ ...draft, text: value });
              }}
              placeholder="Write a prompt or press Esc while a turn is pending to reclaim it..."
              className="w-full min-w-0 rounded-lg border border-input-border bg-input px-2.5 py-2 text-ui-base text-foreground placeholder:text-foreground-subtlest focus:border-input-border-focused focus:bg-input-focused"
            />
          </label>
        </div>

        {hasTable ? (
          <div
            role="toolbar"
            aria-label="Structured chat table copy bar"
            data-testid="chat-table-copy-bar"
            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2"
          >
            <span className="text-ui-sm text-foreground-subtle">
              {tableData?.caption ?? `Table (${tableData?.rows.length ?? 0} rows)`}
            </span>
            <div className="flex flex-wrap items-center gap-1.5">
              {COPY_FORMATS.map(({ format, label }) => (
                <Button
                  key={format}
                  type="button"
                  size="xs"
                  variant={copiedFormat === format ? "selected" : "outline"}
                  data-testid={`chat-table-copy-${format}`}
                  onClick={() => void handleCopyTable(format)}
                >
                  {label}
                </Button>
              ))}
            </div>
          </div>
        ) : null}

        {statusMessage ? (
          <div
            role="status"
            aria-live="polite"
            data-testid="composer-controls-status"
            className="text-ui-xs text-foreground-subtle"
          >
            {statusMessage}
          </div>
        ) : null}
      </CardContent>
    </Card>
  );
}
