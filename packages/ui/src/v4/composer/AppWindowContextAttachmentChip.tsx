// Row 3151 (specs/appshots.md, "Include app text"): the inspectable icon an Appshot's window text
// shows by — a pill whose hover card lists each captured window and shows its accessibility text.
import { FileTextIcon, Trash2Icon } from "lucide-react";
import type { AttachmentHoverCardContentProps } from "@/components/ai-elements/attachments.js";
import { Button } from "@/components/ui/button.js";
import type { AppWindowContextComposerAttachment } from "@/lib/appWindowContext.js";
import { ContextAttachmentPill } from "@/v4/composer/ContextAttachmentPill.js";

function contextLabel(context: AppWindowContextComposerAttachment): string {
  return context.windowTitle ? `${context.app} — ${context.windowTitle}` : context.app;
}

export function AppWindowContextAttachmentChip({
  contexts,
  contentAlign = "start",
  onRemove,
  onRemoveAll,
}: {
  contexts: readonly AppWindowContextComposerAttachment[];
  contentAlign?: AttachmentHoverCardContentProps["align"];
  onRemove?: (id: string) => void;
  onRemoveAll?: () => void;
}) {
  if (contexts.length === 0) return null;
  const first = contexts[0];
  const label =
    contexts.length === 1 && first
      ? `App text — ${contextLabel(first)}`
      : `App text ×${contexts.length}`;
  return (
    <ContextAttachmentPill
      contentAlign={contentAlign}
      icon={<FileTextIcon className="size-4 shrink-0 text-foreground-subtle" />}
      label={label}
      onRemoveAll={onRemoveAll}
      removeLabel="Remove the captured app text"
      triggerProps={{ "data-testid": "app-window-context-chip" }}
    >
      {contexts.map((context) => (
        <div
          key={context.id}
          data-testid="app-window-context-item"
          className="group/context flex min-h-7 cursor-default gap-2 rounded-lg px-2 py-1 text-ui-base/relaxed text-foreground"
        >
          <FileTextIcon className="mt-1 size-4 shrink-0 text-foreground-subtle" />
          <div className="min-w-0 flex-1">
            <div className="truncate font-medium">{contextLabel(context)}</div>
            <div className="truncate text-ui-base text-foreground-subtlest">
              {new Date(context.capturedAt).toLocaleTimeString()}
              {context.clipped ? " · text truncated" : ""}
            </div>
            <pre
              data-testid="app-window-context-text"
              className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-md bg-surface px-2 py-1 font-mono text-ui-base text-foreground-subtle"
            >
              {context.text}
            </pre>
          </div>
          {onRemove ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              className="mt-0.5 size-5 shrink-0 rounded-sm text-foreground-subtle opacity-0 transition-opacity hover:text-foreground group-hover/context:opacity-100"
              aria-label="Remove this app text"
              title="Remove this app text"
              onClick={(event) => {
                event.stopPropagation();
                onRemove(context.id);
              }}
            >
              <Trash2Icon className="size-3.5" />
            </Button>
          ) : null}
        </div>
      ))}
    </ContextAttachmentPill>
  );
}
