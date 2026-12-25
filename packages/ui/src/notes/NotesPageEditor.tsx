// One note page (specs/notes-pages.md): a title that renames on Enter or blur and a Markdown body that saves itself
// shortly after typing stops and when another page is opened.
import { useEffect, useRef, useState } from "react";
import { Input } from "@/components/ui/input.js";
import { Textarea } from "@/components/ui/textarea.js";

const AUTOSAVE_MS = 600;

export function NotesPageEditor({ pageId, title, body, onRename, onSaveBody }: {
  pageId: string;
  title: string;
  body: string;
  onRename(title: string): void;
  onSaveBody(body: string): Promise<boolean>;
}) {
  const [titleDraft, setTitleDraft] = useState(title);
  const [bodyDraft, setBodyDraft] = useState(body);
  const [status, setStatus] = useState<"saved" | "saving" | "unsaved">("saved");
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pending = useRef<string | null>(null);
  const saveRef = useRef(onSaveBody);
  saveRef.current = onSaveBody;

  const flush = () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const text = pending.current;
    if (text === null) return;
    pending.current = null;
    setStatus("saving");
    void saveRef.current(text).then((ok) => setStatus(ok ? "saved" : "unsaved"));
  };
  useEffect(() => () => flush(), []);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2" data-testid="notes-editor" data-page-id={pageId}>
      <Input
        size="lg" aria-label="Page title" data-testid="notes-title-input" value={titleDraft} maxLength={200}
        onChange={(event) => setTitleDraft(event.target.value)}
        onBlur={() => { if (titleDraft.trim() && titleDraft.trim() !== title) onRename(titleDraft.trim()); else setTitleDraft(title); }}
        onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
      />
      <Textarea
        aria-label="Page body (Markdown)" data-testid="notes-body-input" className="min-h-40 flex-1 resize-none font-mono" value={bodyDraft}
        placeholder="Write Markdown here."
        onChange={(event) => {
          setBodyDraft(event.target.value);
          pending.current = event.target.value;
          setStatus("unsaved");
          if (timer.current) clearTimeout(timer.current);
          timer.current = setTimeout(flush, AUTOSAVE_MS);
        }}
        onBlur={flush}
      />
      <p className="text-ui-xs text-foreground-subtle" role="status" data-testid="notes-save-status">
        {status === "saved" ? "Saved" : status === "saving" ? "Saving" : "Unsaved changes"}
      </p>
    </div>
  );
}
