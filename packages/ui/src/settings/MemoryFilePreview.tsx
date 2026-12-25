import { useEffect, useState } from "react";
import type { IMemoryService } from "@orvlet/services";
import { Button } from "@/components/ui/button.js";
import {
  Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger,
} from "@/components/ui/dialog.js";

type Props = {
  service: Pick<IMemoryService, "readProjectMemoryFile">;
  workspaceId: string;
  fileName: string;
};

type Preview =
  | { status: "loading" }
  | { status: "ready"; content: string }
  | { status: "error"; message: string };

function PreviewContent({ service, workspaceId, fileName }: Props) {
  const [preview, setPreview] = useState<Preview>({ status: "loading" });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let current = true;
    void service.readProjectMemoryFile({ workspaceId, fileName }).then(
      ({ content }) => { if (current) setPreview({ status: "ready", content }); },
      (cause: unknown) => {
        if (current) setPreview({ status: "error", message: cause instanceof Error ? cause.message : "Could not read this memory file." });
      },
    );
    return () => { current = false; };
  }, [service, workspaceId, fileName, attempt]);

  if (preview.status === "loading") {
    return <p role="status" className="text-ui-sm text-foreground-subtle">Loading memory file…</p>;
  }
  if (preview.status === "error") {
    return (
      <div className="space-y-2">
        <p role="alert" className="text-ui-sm text-destructive">{preview.message}</p>
        <Button size="sm" variant="outline" onClick={() => {
          setPreview({ status: "loading" });
          setAttempt((value) => value + 1);
        }}>Try again</Button>
      </div>
    );
  }
  if (!preview.content.trim()) {
    return <p className="text-ui-sm text-foreground-subtle">This memory file is empty.</p>;
  }
  return (
    <pre tabIndex={0} className="max-h-[60vh] overflow-auto whitespace-pre-wrap break-words rounded-md border border-[var(--color-card-border)] p-3 font-mono text-ui-sm focus-visible:ring-2 focus-visible:ring-ring">
      {preview.content}
    </pre>
  );
}

export function MemoryFilePreview(props: Props) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button type="button" size="sm" variant="ghost" className="mr-2 shrink-0" aria-label={`Preview ${props.fileName}`}>Preview</Button>
      </DialogTrigger>
      <DialogContent className="w-full max-w-2xl">
        <DialogHeader>
          <DialogTitle className="break-all">{props.fileName}</DialogTitle>
          <DialogDescription>Saved project memory in Markdown</DialogDescription>
        </DialogHeader>
        {open ? <PreviewContent {...props} /> : null}
      </DialogContent>
    </Dialog>
  );
}
