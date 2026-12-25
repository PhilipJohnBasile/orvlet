// Copy picker (specs/conversation-actions.md, "Copy picker", row 1805): choose the full reply, one
// code block or one block quote, and copy it as Markdown or as rich text.
import { useCallback, useMemo, useState } from "react";
import { Button } from "@/components/ui/button.js";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog.js";
import { toast } from "@/components/ui/toast.js";
import { logger } from "@/logger.js";
import { buildCopyPickerParts, copyPayloadForPart, type CopyPickerMode } from "./assistantCopyPicker.js";
import { writeCopyPayload } from "./copyPickerClipboard.js";

export function CopyPickerDialog({
  text,
  open,
  onOpenChange,
}: {
  text: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const parts = useMemo(() => buildCopyPickerParts(text), [text]);
  const [selectedId, setSelectedId] = useState("reply");
  const selected = parts.find((part) => part.id === selectedId) ?? parts[0] ?? null;
  const copy = useCallback(
    (mode: CopyPickerMode) => {
      if (!selected) return;
      void writeCopyPayload(copyPayloadForPart(selected, mode)).then(
        () => {
          toast(mode === "rich" ? "Copied with formatting." : "Copied.");
          onOpenChange(false);
        },
        (error: unknown) => {
          logger.warn("[CopyPicker] copy failed", { error: error instanceof Error ? error.message : String(error) });
          toast("Could not copy to the clipboard.", { variant: "warning" });
        },
      );
    },
    [onOpenChange, selected],
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent data-testid="copy-picker">
        <DialogHeader>
          <DialogTitle>Copy from this reply</DialogTitle>
          <DialogDescription>Choose the whole reply, a code block or a quote.</DialogDescription>
        </DialogHeader>
        <div className="flex max-h-72 flex-col gap-1 overflow-auto" role="listbox" aria-label="Parts of the reply">
          {parts.map((part) => (
            <button
              key={part.id}
              type="button"
              role="option"
              aria-selected={part.id === selected?.id}
              data-testid={`copy-picker-part-${part.id}`}
              onClick={() => setSelectedId(part.id)}
              className="rounded-md border border-border px-2 py-1.5 text-left text-ui-base aria-selected:border-primary aria-selected:bg-surface"
            >
              <span className="block font-medium text-foreground">{part.label}</span>
              <span className="block truncate font-mono text-ui-sm text-foreground-subtle">{part.preview}</span>
            </button>
          ))}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => copy("plain")} data-testid="copy-picker-plain">
            Copy text
          </Button>
          <Button type="button" variant="outline" size="sm" onClick={() => copy("markdown")} data-testid="copy-picker-markdown">
            Copy as Markdown
          </Button>
          <Button type="button" size="sm" onClick={() => copy("rich")} data-testid="copy-picker-rich">
            Copy with formatting
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
