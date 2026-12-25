import type { RefObject } from "react";
import { MessageSquarePlusIcon, MinusIcon, PlusIcon } from "lucide-react";
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog.js";
import { Button } from "@/components/ui/button.js";
import { Input } from "@/components/ui/input.js";
import type { Annotation } from "./geometry.js";

export interface ImageEditorTextDraftPopoverProps {
  textDraft: Annotation;
  saving: boolean;
  onChangeText: (text: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}

export function ImageEditorTextDraftPopover({
  textDraft,
  saving,
  onChangeText,
  onCommit,
  onCancel,
}: ImageEditorTextDraftPopoverProps) {
  return (
    <div
      className="pointer-events-auto absolute left-1/2 top-20 z-30 flex max-w-full -translate-x-1/2 items-center gap-1.5 rounded-xl border border-popover-border bg-popover p-2 shadow-md"
      onKeyDown={(event) => event.stopPropagation()}
    >
      <Input
        autoFocus
        aria-label="Annotation text"
        placeholder="Add label"
        value={textDraft.text ?? ""}
        disabled={saving}
        className="w-48 text-mobile-input-safe sm:text-ui-base"
        onChange={(event) => onChangeText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter" && !event.nativeEvent.isComposing) {
            event.preventDefault();
            onCommit();
          } else if (event.key === "Escape") {
            event.preventDefault();
            onCancel();
          }
        }}
      />
      <Button type="button" size="default" disabled={saving} onClick={onCommit}>
        Apply
      </Button>
    </div>
  );
}

export interface ImageEditorZoomBarProps {
  scale: number;
  dirty: boolean;
  saving: boolean;
  onZoomOut: () => void;
  onResetZoom: () => void;
  onZoomIn: () => void;
  onSave: () => void;
}

export function ImageEditorZoomBar({
  scale,
  dirty,
  saving,
  onZoomOut,
  onResetZoom,
  onZoomIn,
  onSave,
}: ImageEditorZoomBarProps) {
  return (
    <div className="pointer-events-auto absolute bottom-4 left-1/2 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-popover-border bg-popover/95 p-1 shadow-md [app-region:no-drag]">
      <Button
        type="button"
        aria-label="Zoom out"
        className="rounded-full"
        disabled={saving || scale <= 0.5}
        onClick={onZoomOut}
        size="icon-sm"
        variant="ghost"
      >
        <MinusIcon />
      </Button>
      <button
        type="button"
        title="Reset zoom"
        onClick={onResetZoom}
        className="min-w-12 text-center text-ui-sm text-foreground"
      >
        {Math.round(scale * 100)}%
      </button>
      <Button
        type="button"
        aria-label="Zoom in"
        className="rounded-full"
        disabled={saving || scale >= 3}
        onClick={onZoomIn}
        size="icon-sm"
        variant="ghost"
      >
        <PlusIcon />
      </Button>
      {dirty ? (
        <Button
          type="button"
          data-image-preview-save=""
          data-testid="image-editor-add-to-chat"
          variant="default"
          size="sm"
          disabled={saving}
          onClick={onSave}
        >
          <MessageSquarePlusIcon className="size-3.5" />
          Add to chat
        </Button>
      ) : null}
    </div>
  );
}

export interface ImageEditorUnsavedDialogProps {
  open: boolean;
  saving: boolean;
  keepEditingRef: RefObject<HTMLButtonElement | null>;
  onKeepEditing: () => void;
  onDiscard: () => void;
  onSave: () => void;
}

export function ImageEditorUnsavedDialog({
  open,
  saving,
  keepEditingRef,
  onKeepEditing,
  onDiscard,
  onSave,
}: ImageEditorUnsavedDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !saving) onKeepEditing();
      }}
    >
      <AlertDialogContent
        data-testid="image-editor-unsaved-dialog"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          keepEditingRef.current?.focus();
        }}
        onKeyDown={(event) => event.stopPropagation()}
        onEscapeKeyDown={(event) => {
          event.preventDefault();
          if (!saving) onKeepEditing();
        }}
      >
        <AlertDialogTitle>Discard image annotations?</AlertDialogTitle>
        <AlertDialogDescription>
          You have unsaved annotations on this image. Add the edited image to chat or discard your changes.
        </AlertDialogDescription>
        <AlertDialogFooter>
          <Button ref={keepEditingRef} type="button" variant="ghost" disabled={saving} onClick={onKeepEditing}>
            Keep editing
          </Button>
          <Button type="button" variant="outline" disabled={saving} onClick={onDiscard}>
            Discard
          </Button>
          <Button type="button" disabled={saving} onClick={onSave}>
            Add to chat
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
