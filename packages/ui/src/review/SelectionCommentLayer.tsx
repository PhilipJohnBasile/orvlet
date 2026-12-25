// Select text, then comment on it (specs/review-feedback.md): wraps rendered text (a Markdown
// artifact, a plan). A text selection inside shows a floating Comment button near its end; the
// form stores a review comment with the selected text as its quote.
import { useCallback, useRef, useState, type ReactNode } from "react";
import { MessageSquarePlusIcon } from "lucide-react";
import { clampReviewQuote } from "@orvlet/shared";
import { Button } from "@/components/ui/button.js";
import { ReviewCommentForm } from "@/review/ReviewCommentForm.js";

interface PendingSelection {
  quote: string;
  top: number;
}

export function SelectionCommentLayer({
  enabled,
  onSave,
  children,
}: {
  /** False hides the button (no task, or no comment store on the host). */
  enabled: boolean;
  /** Stores the comment; resolves true when it was saved. */
  onSave: (quote: string, body: string) => Promise<boolean>;
  children: ReactNode;
}) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [selection, setSelection] = useState<PendingSelection | null>(null);
  const [editing, setEditing] = useState<PendingSelection | null>(null);

  const readSelection = useCallback(() => {
    if (!enabled || editing) return;
    const container = containerRef.current;
    const current = window.getSelection();
    if (!container || !current) {
      setSelection(null);
      return;
    }
    let quote = "";
    let bounds: DOMRect | null = null;
    if (!current.isCollapsed && current.rangeCount > 0) {
      const range = current.getRangeAt(0);
      if (container.contains(range.commonAncestorContainer)) {
        quote = current.toString().trim();
        bounds = range.getBoundingClientRect();
      }
    }
    if (!quote) {
      // Text inside a shadow root (code blocks, tables) is reported by that root's own selection.
      for (const element of container.querySelectorAll("*")) {
        const root = element.shadowRoot as (ShadowRoot & { getSelection?: () => Selection | null }) | null;
        const shadowSelection = root?.getSelection?.();
        const text = shadowSelection?.toString().trim() ?? "";
        if (text && shadowSelection && shadowSelection.rangeCount > 0) {
          quote = text;
          bounds = shadowSelection.getRangeAt(0).getBoundingClientRect();
          break;
        }
      }
    }
    if (!quote || !bounds) {
      setSelection(null);
      return;
    }
    const frame = container.getBoundingClientRect();
    setSelection({ quote: clampReviewQuote(quote), top: Math.max(0, bounds.bottom - frame.top + container.scrollTop + 4) });
  }, [editing, enabled]);

  return (
    <div
      ref={containerRef}
      className="relative"
      onMouseUp={readSelection}
      onKeyUp={(event) => {
        if (event.shiftKey || event.key === "Shift") readSelection();
      }}
    >
      {children}
      {selection && !editing ? (
        <div className="absolute right-2 z-10" style={{ top: selection.top }}>
          <Button
            type="button"
            size="sm"
            variant="outline"
            data-testid="selection-comment-button"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setEditing(selection);
              setSelection(null);
            }}
          >
            <MessageSquarePlusIcon className="size-3.5" aria-hidden="true" />
            Comment
          </Button>
        </div>
      ) : null}
      {editing ? (
        <div className="absolute inset-x-2 z-10" style={{ top: editing.top }}>
          <ReviewCommentForm
            quote={editing.quote}
            onCancel={() => setEditing(null)}
            onSave={async (body) => {
              const ok = await onSave(editing.quote, body);
              if (ok) setEditing(null);
              return ok;
            }}
          />
        </div>
      ) : null}
    </div>
  );
}
