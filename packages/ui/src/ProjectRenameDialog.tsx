// Rename-project dialog (specs/sidebar-organization.md): sets a display name only; the folder,
// identity and routing are unchanged. An empty value restores the folder name.
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button.js";
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog.js";
import { Input } from "@/components/ui/input.js";
import { isImeComposingKeyEvent } from "@/lib/imeComposition.js";

interface ProjectRenameIntl {
  formatMessage: (desc: { id: string }, values?: Record<string, string>) => string;
}

export function ProjectRenameDialog({
  open,
  currentName,
  folderName,
  intl,
  onOpenChange,
  onConfirm,
}: {
  open: boolean;
  /** The name currently shown (custom name if set, else the folder name). */
  currentName: string;
  folderName: string;
  intl: ProjectRenameIntl;
  onOpenChange: (open: boolean) => void;
  onConfirm: (name: string) => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const compositionActiveRef = useRef(false);
  const [value, setValue] = useState(currentName);

  // Each open starts from the name currently shown, selected for quick replacement.
  useEffect(() => {
    if (!open) return;
    setValue(currentName);
    const frame = requestAnimationFrame(() => inputRef.current?.select());
    return () => cancelAnimationFrame(frame);
  }, [open, currentName]);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-xl overflow-hidden rounded-2xl p-0">
        <div className="flex min-w-0 flex-col gap-6 p-6">
          <DialogHeader className="space-y-2">
            <DialogTitle>{intl.formatMessage({ id: "workspaceSidebar.renameProject" })}</DialogTitle>
          </DialogHeader>
          <div className="flex min-w-0 flex-col space-y-2">
            <Input
              ref={inputRef}
              value={value}
              size="lg"
              maxLength={100}
              placeholder={folderName}
              aria-label={intl.formatMessage({ id: "workspaceSidebar.renameProject" })}
              onChange={(event) => setValue(event.target.value)}
              onCompositionEnd={() => {
                compositionActiveRef.current = false;
              }}
              onCompositionStart={() => {
                compositionActiveRef.current = true;
              }}
              onKeyDown={(event) => {
                if (event.key !== "Enter") return;
                if (
                  isImeComposingKeyEvent({
                    compositionActive: compositionActiveRef.current,
                    nativeEvent: event.nativeEvent,
                  })
                ) {
                  return;
                }
                event.preventDefault();
                onConfirm(value);
              }}
            />
            <p className="text-ui-sm text-foreground-subtle">
              {intl.formatMessage({ id: "workspaceSidebar.renameProjectHelp" }, { folderName })}
            </p>
          </div>
          <DialogFooter className="flex items-center justify-end gap-3">
            <Button
              type="button"
              variant="secondary"
              size="lg"
              className="h-10 min-w-0 px-5"
              onClick={() => onOpenChange(false)}
            >
              {intl.formatMessage({ id: "common.cancel" })}
            </Button>
            <Button type="button" size="lg" className="h-10 min-w-0 px-5" onClick={() => onConfirm(value)}>
              {intl.formatMessage({ id: "common.save" })}
            </Button>
          </DialogFooter>
        </div>
      </DialogContent>
    </Dialog>
  );
}
